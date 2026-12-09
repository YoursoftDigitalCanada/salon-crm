// WhatsApp templates (Phase 11 "template manager + Meta sync"; PLAN.md §2I, review log #55). Outside the 24 hours after
// a client last wrote, WhatsApp only delivers templates Meta has approved. Each event gets one template per language,
// written in the salon's own words like every other channel; we turn the words into Meta's positional slots, send it
// for review, and follow its status (Meta's webhook, or "Check with Meta"). Templates made in WhatsApp Manager are
// listed too, read-only. Kept in `wa_templates`: `components` is { meta: Meta's components, params: the word behind
// each slot (null for ones made elsewhere), text: the salon's text }.
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { ChannelError } from "@salon/channels";
import { type PrismaClient, tenantsByWabaId, type Tx, withTenant } from "@salon/db";
import {
  DEFAULT_TEMPLATES,
  MESSAGE_EVENT_KEYS,
  MESSAGE_EVENTS,
  type MessageEvent,
  type MessageLocale,
  messageLocale,
  needsFooter,
  toWaBody,
  toWaCampaignBody,
  waCampaignKey,
  waCampaignName,
  WA_DOCUMENT_EVENTS,
  WA_LANGUAGE,
  waCategory,
  waMarketingParts,
  waTemplateButtons,
  waTemplateName,
} from "@salon/domain";
import type { WaTemplateKind, WaTemplateSave, WaTemplateStatus } from "@salon/shared";
import { waCreateTemplate, waDeleteTemplate, waUploadHandle, waEditTemplate, waListTemplates, waTemplateComponents, type WaTemplateEvent, waTemplateStatus } from "@salon/whatsapp";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { ChannelsService } from "../channels/channels.service";
import { TemplatesService } from "../messaging/templates.service";
import { sampleReceipt } from "../sales/receipt";
import { ReceiptPdf } from "../sales/receipt-pdf";
import { WhatsAppService } from "./whatsapp.service";
import { waConnection, waWindowOpen } from "./wa-provider";

/** What `wa_templates.components` holds. */
export interface WaStored {
  meta: Array<Record<string, unknown>>;
  params: string[] | null;
  text: string | null;
}

const asStored = (j: unknown): WaStored => {
  const o = (j && typeof j === "object" && !Array.isArray(j) ? j : {}) as Partial<WaStored>;
  return { meta: Array.isArray(o.meta) ? o.meta : Array.isArray(j) ? (j as WaStored["meta"]) : [], params: Array.isArray(o.params) ? o.params : null, text: typeof o.text === "string" ? o.text : null };
};
const bodyOf = (meta: WaStored["meta"]) => {
  const b = meta.find((c) => String(c.type).toUpperCase() === "BODY");
  return typeof b?.text === "string" ? b.text : "";
};
const EDITABLE: readonly string[] = ["approved", "rejected", "paused"];
const isEvent = (e: string | null): e is MessageEvent => Boolean(e) && (MESSAGE_EVENT_KEYS as string[]).includes(e!);

@Injectable()
export class WaTemplatesService {
  private readonly log = new Logger("WaTemplates");

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    private readonly wa: WhatsAppService,
    private readonly channels: ChannelsService,
    private readonly templates: TemplatesService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly pdf: ReceiptPdf,
  ) {}

  /** The salon's connected account with its keys, or a clear refusal. */
  private async account(a: TenantAuth) {
    const acct = await this.wa.account(a.tenantId);
    if (!acct) throw new BadRequestException({ code: "WA_NOT_CONNECTED", message: "Connect WhatsApp first (Settings → Channels)." });
    return acct;
  }

  private own(tx: Tx, tenantId: string, waAccountId: string, event: MessageEvent, language: string) {
    return tx.waTemplate.findFirst({ where: { tenantId, waAccountId, eventKey: event, language, deletedAt: null } });
  }

  /** GET /whatsapp/templates?locale=: each event's WhatsApp template in that language, and those made elsewhere. */
  async list(a: TenantAuth, k: WaTemplateKind) {
    const acct = await this.wa.account(a.tenantId);
    const language = WA_LANGUAGE[k.locale];
    // Phase 18E: through Twilio, Meta's templates aren't managed here (the Content SIDs are mapped in Settings → Channels).
    if (!acct) return { connected: false, language, data: [], other: [], ...((await this.wa.connection(a.tenantId))?.provider === "twilio" ? { provider: "twilio" as const } : {}) };
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const rows = await tx.waTemplate.findMany({ where: { tenantId: a.tenantId, waAccountId: acct.id, language, deletedAt: null }, orderBy: { name: "asc" } });
        const byEvent = new Map(rows.filter((r) => r.eventKey).map((r) => [r.eventKey!, r]));
        return {
          connected: true,
          language,
          data: MESSAGE_EVENT_KEYS.map((event) => {
            const own = byEvent.get(event);
            const stored = own ? asStored(own.components) : null;
            return {
              event,
              audience: MESSAGE_EVENTS[event].audience,
              marketing: MESSAGE_EVENTS[event].marketing,
              words: [...MESSAGE_EVENTS[event].vars],
              body: stored?.text ?? DEFAULT_TEMPLATES[k.locale][event].body,
              defaultBody: DEFAULT_TEMPLATES[k.locale][event].body,
              buttons: [...waTemplateButtons(event, k.locale), ...(needsFooter(event) ? [waMarketingParts(k.locale, "", "").link.text] : [])],
              status: (own?.status ?? null) as WaTemplateStatus | null,
              name: own?.name ?? null,
              rejectedReason: own?.rejectedReason ?? null,
              updatedAt: own?.updatedAt.toISOString() ?? null,
            };
          }),
          other: rows
            .filter((r) => !r.eventKey)
            .map((r) => ({ name: r.name, category: r.category, status: r.status as WaTemplateStatus, body: bodyOf(asStored(r.components).meta), rejectedReason: r.rejectedReason })),
        };
      },
      { userId: a.userId },
    );
  }

  /** The text as Meta's template: its parts with an example for each slot (this salon's sample words). */
  private async build(a: TenantAuth, event: MessageEvent, locale: MessageLocale, text: string, documentHandle?: string): Promise<WaStored> {
    const b = toWaBody(event, text);
    if (!b.ok) throw new BadRequestException({ code: "VALIDATION_ERROR", message: b.error, fields: { body: [b.error] } });
    const t = await withTenant(this.prisma, a.tenantId, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true, timezone: true, currency: true, country: true } }));
    const vars = this.templates.sampleVars(locale, t) as Record<string, string | undefined>;
    const examples = b.params.map((p) => vars[p] || p.replace(/_/g, " "));
    const buttons = waTemplateButtons(event, locale);
    // Marketing, and notices about a package or membership, carry the salon's name and the unsubscribe link (CASL, review log #65, #67).
    const extra = needsFooter(event) ? waMarketingParts(locale, t.name, this.env.BOOKING_URL) : {};
    return { meta: waTemplateComponents(b.text, examples, buttons, documentHandle, extra), params: b.params, text: text.trim() };
  }

  /**
   * The receipt template's example PDF (review log #58): a sample bill in the salon's name and language, uploaded to the
   * Meta app the number is connected through (the platform's, or the salon's own); the handle goes in the template's header.
   */
  private async documentHandle(a: TenantAuth, token: string) {
    const t = await withTenant(this.prisma, a.tenantId, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true, locale: true, country: true, currency: true } }));
    const pdf = await this.pdf.render(sampleReceipt(t));
    // To the app the number is connected through: the salon's own Meta app (Phase 18C) or the platform's.
    const app = await this.wa.appOf(a.tenantId);
    if (!app) throw new BadRequestException({ code: "WA_NOT_SET_UP", message: "WhatsApp isn't set up on this server yet." });
    return waUploadHandle(this.channels.fetchMedia, app.appId, token, { name: "receipt-sample.pdf", type: "application/pdf", bytes: new Uint8Array(pdf) });
  }

  private refused(err: unknown): never {
    this.log.warn(`template call failed: ${String(err)}`);
    if (err instanceof ChannelError && err.retryable) throw new BadRequestException({ code: "CHANNEL_UNREACHABLE", message: "WhatsApp didn't answer. Try again in a minute." });
    throw new BadRequestException({ code: "CHANNEL_REJECTED", message: `WhatsApp didn't accept it: ${err instanceof Error ? err.message : "no answer"}` });
  }

  /**
   * PUT /whatsapp/templates/:event: the salon's text. Not yet sent to Meta: kept as a draft. Already approved, rejected or
   * paused: the edit goes to Meta for review at once. In review: wait (Meta doesn't allow edits then).
   */
  async save(a: TenantAuth, event: MessageEvent, d: WaTemplateSave) {
    const acct = await this.account(a);
    const language = WA_LANGUAGE[d.locale];
    let stored = await this.build(a, event, d.locale, d.body);
    const own = await withTenant(this.prisma, a.tenantId, (tx) => this.own(tx, a.tenantId, acct.id, event, language));
    if (own?.status === "pending") throw new ConflictException({ code: "WA_TEMPLATE_IN_REVIEW", message: "Meta is reviewing this template. Change it once the review is done." });
    let status: WaTemplateStatus = (own?.status as WaTemplateStatus | undefined) ?? "draft";
    if (own?.metaTemplateId && EDITABLE.includes(own.status)) {
      try {
        if (WA_DOCUMENT_EVENTS.includes(event)) stored = await this.build(a, event, d.locale, d.body, await this.documentHandle(a, acct.accessToken));
        await waEditTemplate(this.channels.fetch, acct.accessToken, own.metaTemplateId, stored.meta);
      } catch (err) {
        this.refused(err);
      }
      status = "pending";
    }
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:wa-template:${event}:${language}`}, 0))`;
        const cur = await this.own(tx, a.tenantId, acct.id, event, language);
        const data = { components: stored as object, status, rejectedReason: status === "pending" ? null : (cur?.rejectedReason ?? null) };
        if (cur) await tx.waTemplate.update({ where: { id: cur.id }, data });
        else
          await tx.waTemplate.create({
            data: { tenantId: a.tenantId, waAccountId: acct.id, eventKey: event, language, category: MESSAGE_EVENTS[event].marketing ? "marketing" : "utility", name: await this.nextName(tx, acct.id, event, language), ...data },
          });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "whatsapp.template.save", entity: "wa_template", entityId: cur?.id, ip: a.ip, diff: { event, language, status, text: stored.text } });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "whatsapp-templates" });
    return this.list(a, d);
  }

  /** A name Meta hasn't seen on this account in this language (a deleted name can't be reused for 30 days). */
  private async nextName(tx: Tx, waAccountId: string, event: MessageEvent, language: string) {
    const n = await tx.waTemplate.count({ where: { waAccountId, eventKey: event, language } });
    return waTemplateName(event, n + 1);
  }

  /** POST /whatsapp/templates/:event/submit: send the draft (or the default text) to Meta for review. */
  async submit(a: TenantAuth, event: MessageEvent, k: WaTemplateKind) {
    const acct = await this.account(a);
    const language = WA_LANGUAGE[k.locale];
    const own = await withTenant(this.prisma, a.tenantId, (tx) => this.own(tx, a.tenantId, acct.id, event, language));
    if (own && own.status !== "draft") throw new ConflictException({ code: "WA_TEMPLATE_SUBMITTED", message: "This template has already been sent to Meta." });
    const stored = own ? asStored(own.components) : await this.build(a, event, k.locale, DEFAULT_TEMPLATES[k.locale][event].body);
    // A draft from before the words changed is checked again.
    let fresh = await this.build(a, event, k.locale, stored.text ?? "");
    const name = own?.name ?? (await withTenant(this.prisma, a.tenantId, (tx) => this.nextName(tx, acct.id, event, language)));
    let res: { id: string; status: string };
    try {
      if (WA_DOCUMENT_EVENTS.includes(event)) fresh = await this.build(a, event, k.locale, fresh.text ?? "", await this.documentHandle(a, acct.accessToken));
      res = await waCreateTemplate(this.channels.fetch, acct.accessToken, acct.wabaId, { name, language, category: waCategory(event), components: fresh.meta });
    } catch (err) {
      this.refused(err);
    }
    const status = (waTemplateStatus(res.status) ?? "pending") as WaTemplateStatus;
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const data = { components: fresh as object, status, metaTemplateId: res.id, rejectedReason: null };
        if (own) await tx.waTemplate.update({ where: { id: own.id }, data });
        else await tx.waTemplate.create({ data: { tenantId: a.tenantId, waAccountId: acct.id, eventKey: event, language, name, category: MESSAGE_EVENTS[event].marketing ? "marketing" : "utility", ...data } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "whatsapp.template.submit", entity: "wa_template", entityId: own?.id, ip: a.ip, diff: { event, language, name, metaTemplateId: res.id } });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "whatsapp-templates" });
    return this.list(a, k);
  }

  /** DELETE /whatsapp/templates/:event?locale=: removed at Meta (if sent) and here; the event's default text stays. */
  async remove(a: TenantAuth, event: MessageEvent, k: WaTemplateKind) {
    const acct = await this.account(a);
    const language = WA_LANGUAGE[k.locale];
    const own = await withTenant(this.prisma, a.tenantId, (tx) => this.own(tx, a.tenantId, acct.id, event, language));
    if (!own) throw new NotFoundException({ code: "NOT_FOUND", message: "There's no WhatsApp template for this message" });
    if (own.metaTemplateId) {
      try {
        await waDeleteTemplate(this.channels.fetch, acct.accessToken, acct.wabaId, { id: own.metaTemplateId, name: own.name });
      } catch (err) {
        this.refused(err);
      }
    }
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await tx.waTemplate.update({ where: { id: own.id }, data: { deletedAt: new Date() } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "whatsapp.template.delete", entity: "wa_template", entityId: own.id, ip: a.ip, diff: { event, language, name: own.name } });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "whatsapp-templates" });
    return this.list(a, k);
  }

  /**
   * POST /whatsapp/templates/sync: "Check with Meta". Our templates take Meta's status (one Meta no longer has is
   * removed here); templates made in WhatsApp Manager are added (or updated) as read-only ones.
   */
  async sync(a: TenantAuth, k: WaTemplateKind) {
    const acct = await this.account(a);
    let remote;
    try {
      remote = await waListTemplates(this.channels.fetch, acct.accessToken, acct.wabaId);
    } catch (err) {
      this.refused(err);
    }
    const byId = new Map(remote.map((r) => [r.id, r]));
    const changed = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        let n = 0;
        const rows = await tx.waTemplate.findMany({ where: { tenantId: a.tenantId, waAccountId: acct.id, deletedAt: null } });
        const known = new Set<string>();
        for (const row of rows) {
          if (!row.metaTemplateId) continue;
          known.add(row.metaTemplateId);
          const r = byId.get(row.metaTemplateId);
          const status = r ? waTemplateStatus(r.status) : "deleted";
          if (status === "deleted") {
            await tx.waTemplate.update({ where: { id: row.id }, data: { deletedAt: new Date() } });
            n++;
          } else if (status && status !== row.status) {
            await tx.waTemplate.update({ where: { id: row.id }, data: { status, ...(status === "approved" ? { rejectedReason: null } : {}) } });
            n++;
          }
        }
        for (const r of remote) {
          if (known.has(r.id)) continue;
          const status = waTemplateStatus(r.status);
          if (!status || status === "deleted") continue;
          const category: "marketing" | "authentication" | "utility" = r.category === "MARKETING" ? "marketing" : r.category === "AUTHENTICATION" ? "authentication" : "utility";
          const prev = await tx.waTemplate.findFirst({ where: { waAccountId: acct.id, name: r.name, language: r.language } });
          const data = { status, category, metaTemplateId: r.id, components: { meta: r.components, params: null, text: null } as object, deletedAt: null };
          // A name we made that Meta has under another id: ours from another session; take Meta's.
          if (prev) await tx.waTemplate.update({ where: { id: prev.id }, data: { ...data, ...(isEvent(prev.eventKey) ? {} : { eventKey: null }) } });
          else await tx.waTemplate.create({ data: { tenantId: a.tenantId, waAccountId: acct.id, name: r.name, language: r.language, ...data } });
          n++;
        }
        if (n) await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "whatsapp.template.sync", entity: "wa_template", ip: a.ip, diff: { changed: n } });
        return n;
      },
      { userId: a.userId },
    );
    if (changed) this.realtime.toTenant(a.tenantId, "settings.changed", { area: "whatsapp-templates" });
    return { ...(await this.list(a, k)), changed };
  }

  /**
   * The salon's approved WhatsApp template for an event in a language, for sending (PLAN.md review log #56): its name,
   * Meta's language, the word behind each slot and the salon's text. Null when WhatsApp isn't connected or the template
   * isn't approved (then the message goes another way).
   */
  async approved(tx: Tx, tenantId: string, event: MessageEvent, locale: MessageLocale, to?: string | null) {
    const c = await waConnection(tx, tenantId);
    if (!c) return null;
    if (c.provider === "twilio") return this.twilioContent(tx, tenantId, event, locale, to ?? null);
    const acct = { id: c.id };
    const language = WA_LANGUAGE[locale];
    const row = await tx.waTemplate.findFirst({ where: { tenantId, waAccountId: acct.id, eventKey: event, language, status: "approved", deletedAt: null } });
    const st = row ? asStored(row.components) : null;
    if (!row || !st?.params || st.text === null) return null;
    // How many quick replies the approved template has: a send gives each its payload, and only when they match.
    const all = st.meta.filter((c) => c.type === "BUTTONS").flatMap((c) => (Array.isArray(c.buttons) ? (c.buttons as Array<{ type?: string; url?: string }>) : []));
    const buttons = all.filter((b) => b.type === "QUICK_REPLY").length;
    // A link button ending in a variable: the unsubscribe link of a marketing template (review log #65).
    const link = all.some((b) => b.type === "URL" && /\{\{1\}\}$/.test(b.url ?? ""));
    return { name: row.name, language, params: st.params, text: st.text, buttons, link };
  }

  /**
   * Through Twilio (Phase 18E): the event's Content template the owner mapped in Settings (its SID as the template's
   * name, the words behind {{1}}, {{2}}… as its params), sent outside the 24 hours. No mapping: a client inside the 24
   * hours (`to` wrote lately) still gets the words as free text (an empty template name); anyone else gets the message
   * another way, as a Meta template that isn't approved. The words are the salon's text template for the event (else
   * the default). Quick-reply payloads and link buttons are Meta's: none here.
   */
  private async twilioContent(tx: Tx, tenantId: string, event: MessageEvent, locale: MessageLocale, to: string | null) {
    const tw = await this.channels.waTwilio(tx, tenantId);
    if (!tw) return null;
    const map = tw.cfg.content?.[event];
    if (!map && !(to && (await waWindowOpen(tx, tenantId, to)))) return null;
    const own = await tx.messageTemplate.findFirst({ where: { tenantId, event, channel: "sms", locale, deletedAt: null }, select: { body: true } });
    const text = own?.body ?? DEFAULT_TEMPLATES[locale][event].body;
    return { name: map?.contentSid ?? "", language: WA_LANGUAGE[locale], params: map?.variables ?? [], text, buttons: 0, link: false };
  }

  /* ---------------- a WhatsApp campaign's own template (review log #70) ---------------- */

  /** The campaign's current template (null: never sent to Meta, or its text changed since). */
  campaignTemplate(tx: Tx, tenantId: string, campaignId: string) {
    return tx.waTemplate.findFirst({ where: { tenantId, eventKey: waCampaignKey(campaignId), deletedAt: null }, orderBy: { createdAt: "desc" } });
  }

  /** How a campaign's template stands, for the campaign's page. */
  async campaignStatus(tx: Tx, tenantId: string, campaignId: string) {
    const row = await this.campaignTemplate(tx, tenantId, campaignId);
    return row ? { name: row.name, status: row.status as WaTemplateStatus, rejectedReason: row.rejectedReason, text: asStored(row.components).text } : null;
  }

  /**
   * POST /campaigns/:id/whatsapp: the campaign's words go to Meta for review as a MARKETING template, in the salon's
   * language, with the salon's name and the client's unsubscribe link (as every marketing template, review log #65).
   * A campaign is sent on WhatsApp only once Meta approves it. Each new text is a new template (a new name).
   */
  async submitCampaign(a: TenantAuth, c: { id: string; body: string }) {
    const acct = await this.account(a);
    const b = toWaCampaignBody(c.body);
    if (!b.ok) throw new BadRequestException({ code: "VALIDATION_ERROR", message: b.error, fields: { body: [b.error] } });
    const t = await withTenant(this.prisma, a.tenantId, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true, locale: true, timezone: true, currency: true, country: true } }));
    const locale = messageLocale(t.locale);
    const language = WA_LANGUAGE[locale];
    const key = waCampaignKey(c.id);
    const cur = await withTenant(this.prisma, a.tenantId, (tx) => this.campaignTemplate(tx, a.tenantId, c.id));
    if (cur?.status === "pending") throw new ConflictException({ code: "WA_TEMPLATE_IN_REVIEW", message: "Meta is reviewing this campaign's message. Wait for the answer." });
    // Approved as it is: nothing to send. Rejected, paused or disabled by Meta: a new template may be tried.
    if (cur?.status === "approved" && asStored(cur.components).text === c.body.trim())
      throw new ConflictException({ code: "WA_TEMPLATE_SUBMITTED", message: "This message has already been sent to Meta." });
    const vars = this.templates.sampleVars(locale, t) as Record<string, string | undefined>;
    const examples = b.params.map((p) => vars[p] || p.replace(/_/g, " "));
    const meta = waTemplateComponents(b.text, examples, [], undefined, waMarketingParts(locale, t.name, this.env.BOOKING_URL));
    const name = waCampaignName(c.id, (await withTenant(this.prisma, a.tenantId, (tx) => tx.waTemplate.count({ where: { waAccountId: acct.id, eventKey: key } }))) + 1);
    let res: { id: string; status: string };
    try {
      res = await waCreateTemplate(this.channels.fetch, acct.accessToken, acct.wabaId, { name, language, category: "MARKETING", components: meta });
    } catch (err) {
      this.refused(err);
    }
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await tx.waTemplate.updateMany({ where: { tenantId: a.tenantId, eventKey: key, deletedAt: null }, data: { deletedAt: new Date() } });
        const row = await tx.waTemplate.create({
          data: {
            tenantId: a.tenantId,
            waAccountId: acct.id,
            eventKey: key,
            language,
            name,
            category: "marketing",
            components: { meta, params: b.params, text: c.body.trim() } as object,
            status: (waTemplateStatus(res.status) ?? "pending") as WaTemplateStatus,
            metaTemplateId: res.id,
          },
        });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "whatsapp.template.submit", entity: "wa_template", entityId: row.id, ip: a.ip, diff: { campaignId: c.id, language, name, metaTemplateId: res.id } });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "campaigns.changed", { id: c.id });
  }

  /** The campaign's text changed: its template no longer says it (Meta's stays, unused). In review: wait. */
  async forgetCampaign(tx: Tx, tenantId: string, campaignId: string, body: string) {
    const cur = await this.campaignTemplate(tx, tenantId, campaignId);
    if (!cur || asStored(cur.components).text === body.trim()) return;
    if (cur.status === "pending") throw new ConflictException({ code: "WA_TEMPLATE_IN_REVIEW", message: "Meta is reviewing this campaign's message. Change it once the review is done." });
    await tx.waTemplate.update({ where: { id: cur.id }, data: { deletedAt: new Date() } });
  }

  /** The campaign's approved template, for sending (as `approved` for an event); null: not approved (any more). */
  async campaignApproved(tx: Tx, tenantId: string, campaignId: string) {
    const row = await this.campaignTemplate(tx, tenantId, campaignId);
    const st = row ? asStored(row.components) : null;
    if (!row || row.status !== "approved" || !st?.params || st.text === null) return null;
    const link = st.meta.some((c) => c.type === "BUTTONS" && Array.isArray(c.buttons) && (c.buttons as Array<{ type?: string; url?: string }>).some((b) => b.type === "URL" && /\{\{1\}\}$/.test(b.url ?? "")));
    return { name: row.name, language: row.language, params: st.params, text: st.text, link };
  }

  /** Meta's message_template_status_update webhook: every salon on that account gets the new status. */
  async onStatus(e: WaTemplateEvent & { tenants?: string[] }) {
    const status = waTemplateStatus(e.event);
    if (!status) return 0;
    let n = 0;
    for (const tenantId of e.tenants ?? (await tenantsByWabaId(this.prisma, e.wabaId))) {
      n += await withTenant(this.prisma, tenantId, async (tx) => {
        const which = e.templateId ? { metaTemplateId: e.templateId } : { name: e.name!, language: e.language!, metaTemplateId: { not: null } };
        const rows = await tx.waTemplate.findMany({ where: { tenantId, waAccount: { wabaId: e.wabaId }, deletedAt: null, ...which } });
        for (const row of rows)
          await tx.waTemplate.update({
            where: { id: row.id },
            data:
              status === "deleted"
                ? { deletedAt: new Date() }
                : { status, rejectedReason: status === "rejected" ? (e.reason ?? "Rejected by Meta") : status === "approved" ? null : (e.reason ?? row.rejectedReason) },
          });
        if (rows.length) this.realtime.toTenant(tenantId, "settings.changed", { area: "whatsapp-templates" });
        for (const r of rows) if (r.eventKey?.startsWith("campaign:")) this.realtime.toTenant(tenantId, "campaigns.changed", { id: r.eventKey.slice(9) });
        return rows.length;
      });
    }
    return n;
  }
}
