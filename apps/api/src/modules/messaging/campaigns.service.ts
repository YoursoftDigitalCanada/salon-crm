// Campaigns (PLAN.md §2I "Marketing campaigns: pick a segment → template → schedule → delivery/open stats", §5.9
// campaigns/campaign_recipients, §9 campaign.send; review log #47).
//
// A campaign is one message the salon writes (it may start from one of its templates), to the clients of a segment or,
// said in so many words, to every client, by one channel: email, text, Telegram or Viber. It is sent now or at a time
// the salon picks; a scheduled one can go back to draft until then. The audience is read when it's sent, so a segment
// sends to whoever is in it that day.
//
// Sending is marketing: a client gets it only with consent for that channel (CASL, review log #44), checked when the
// campaign goes out and again when each message leaves the queue; it ends with the salon's details and the client's
// unsubscribe link. Clients without the contact or the consent are counted, not sent to. Messages are written in
// batches of 50 (each its own transaction) and queued 2 seconds apart a batch, about 25 a second, under Telegram's
// 30 a second per bot; Twilio queues texts beyond its own rate. A campaign half-sent when the server stopped is picked up
// again ten minutes later: nothing is sent twice (a recipient row and a message per campaign and client).
//
// Stats: the audience, those skipped (no contact, no consent), and of those sent to: queued, sent, failed, opened (an
// email's pixel loaded, which mail apps that load images ahead count too), clicked (the booking link in it).
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { CAMPAIGN_EVENT, marketingFooter, messageLocale, renderTemplate, toWaCampaignBody, waDailyLimit, waParams } from "@salon/domain";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { CAMPAIGN_MAX_AHEAD_DAYS, type CampaignAudienceQuery, type CampaignChannel, type CampaignRecipientsQuery, type CampaignSave, type CampaignSend, type CampaignStatus } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { type OpenQueue, openQueue } from "../../infra/queues";
import { ChannelsService } from "../channels/channels.service";
import { ClientsService } from "../clients/clients.service";
import { WaTemplatesService } from "../whatsapp/wa-templates.service";
import { WhatsAppService } from "../whatsapp/whatsapp.service";
import { campaignDedupeKey, CampaignLinks } from "./campaign-links";
import { CONSENT_FIELDS, consentOf, MarketingConsentService } from "./marketing-consent.service";
import { NotifyService } from "./notify.service";

const QUEUE = "campaigns";
const TICK_EVERY_MS = 60_000;
const BATCH = 50;
/** Between batches: 50 messages every 2 s. */
const SPACING_MS = 2_000;
const MAX_AUDIENCE = 50_000;
const DAY = 86_400_000;

type Job = { kind: "tick" } | { kind: "send"; tenantId: string; id: string };

/** What a campaign holds about its sending (campaigns.stats). */
export interface CampaignStats {
  audience?: number;
  noContact?: number;
  noConsent?: number;
  queued?: number;
  startedAt?: string;
  finishedAt?: string;
  /** WhatsApp (review log #70): how many wait for room under Meta's messaging limit (sent as it frees up). */
  waiting?: number;
  /** Why it went back to draft without sending (template_off: its WhatsApp template isn't approved any more). */
  error?: "segment_deleted" | "channel_off" | "template_off" | null;
}

/** A pixel: 1×1, transparent. */
export const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

type Row = Prisma.CampaignGetPayload<{ include: { segment: { select: { id: true; name: true; deletedAt: true } } } }>;
type Counts = { total: number; queued: number; sent: number; failed: number; opened: number; clicked: number };

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Campaign not found" });
const invalid = (field: string, message: string) => new BadRequestException({ code: "VALIDATION", message, fields: { [field]: [message] } });

@Injectable()
export class CampaignsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Campaigns");
  private q?: OpenQueue<Job>;
  readonly links: CampaignLinks;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly notify: NotifyService,
    private readonly clients: ClientsService,
    private readonly channels: ChannelsService,
    private readonly consent: MarketingConsentService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly waTemplates: WaTemplatesService,
    private readonly wa: WhatsAppService,
  ) {
    this.links = new CampaignLinks(env.ENCRYPTION_KEY, env.API_PUBLIC_URL);
  }

  async onModuleInit() {
    this.q = openQueue<Job>(this.env, QUEUE, (j) => (j.kind === "send" ? this.dispatch(j.tenantId, j.id) : this.tick()).then(() => undefined), this.log);
    try {
      await this.q.queue.upsertJobScheduler("campaign-tick", { every: TICK_EVERY_MS }, { name: "tick", data: { kind: "tick" } });
    } catch (err) {
      this.log.warn(`campaign scan not scheduled: ${String(err)}`);
    }
  }

  async onModuleDestroy() {
    await this.q?.close();
  }

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** Who a campaign may reach: every client of the salon (the clients list's own filter, with no one's scope on it). */
  private system(tenantId: string): TenantAuth {
    return { userId: "", sessionId: "", tenantId, membershipId: "", role: "owner", perms: ["clients.view"], staffId: null, modules: [], ip: "" };
  }

  /* ---------------- reading ---------------- */

  private async counts(tx: Tx, tenantId: string, ids: string[]): Promise<Map<string, Counts>> {
    if (!ids.length) return new Map();
    const rows = await tx.$queryRaw<{ campaign_id: string; total: bigint; queued: bigint; sent: bigint; failed: bigint; opened: bigint; clicked: bigint }[]>`
      SELECT campaign_id, count(*) AS total,
             count(*) FILTER (WHERE status = 'queued') AS queued,
             count(*) FILTER (WHERE status IN ('sent', 'delivered', 'read')) AS sent,
             count(*) FILTER (WHERE status = 'failed') AS failed,
             count(opened_at) AS opened, count(clicked_at) AS clicked
        FROM campaign_recipients WHERE tenant_id = ${tenantId}::uuid AND campaign_id = ANY (${ids}::uuid[])
       GROUP BY campaign_id`;
    return new Map(rows.map((r) => [r.campaign_id, { total: Number(r.total), queued: Number(r.queued), sent: Number(r.sent), failed: Number(r.failed), opened: Number(r.opened), clicked: Number(r.clicked) }]));
  }

  private view(c: Row, n?: Counts, whatsapp?: Awaited<ReturnType<WaTemplatesService["campaignStatus"]>>) {
    const s = (c.stats ?? {}) as CampaignStats;
    return {
      id: c.id,
      name: c.name,
      status: c.status as CampaignStatus,
      channel: c.channel as CampaignChannel,
      segment: c.segment ? { id: c.segment.id, name: c.segment.name, deleted: c.segment.deletedAt !== null } : null,
      toEveryone: c.toEveryone,
      templateId: c.templateId,
      subject: c.subject,
      body: c.body,
      scheduledAt: c.scheduledAt?.toISOString() ?? null,
      createdAt: c.createdAt.toISOString(),
      stats: {
        audience: s.audience ?? null,
        noContact: s.noContact ?? 0,
        noConsent: s.noConsent ?? 0,
        recipients: n?.total ?? 0,
        queued: n?.queued ?? 0,
        sent: n?.sent ?? 0,
        failed: n?.failed ?? 0,
        opened: n?.opened ?? 0,
        clicked: n?.clicked ?? 0,
        startedAt: s.startedAt ?? null,
        finishedAt: s.finishedAt ?? null,
        waiting: s.waiting ?? 0,
        error: s.error ?? null,
      },
      // A WhatsApp campaign's own template at Meta (review log #70): null until sent for review.
      whatsapp: c.channel === "whatsapp" ? (whatsapp ? { name: whatsapp.name, status: whatsapp.status, rejectedReason: whatsapp.rejectedReason, current: whatsapp.text === c.body.trim() } : null) : undefined,
    };
  }

  private async find(tx: Tx, tenantId: string, id: string): Promise<Row> {
    const c = await tx.campaign.findFirst({ where: { tenantId, id, deletedAt: null }, include: { segment: { select: { id: true, name: true, deletedAt: true } } } });
    if (!c) throw notFound();
    return c;
  }

  /** GET /campaigns: newest first, with their numbers. */
  list(a: TenantAuth) {
    return this.tx(a, async (tx) => {
      const rows = await tx.campaign.findMany({
        where: { tenantId: a.tenantId, deletedAt: null },
        include: { segment: { select: { id: true, name: true, deletedAt: true } } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 200,
      });
      const n = await this.counts(tx, a.tenantId, rows.map((r) => r.id));
      const wa = new Map<string, Awaited<ReturnType<WaTemplatesService["campaignStatus"]>>>();
      for (const r of rows) if (r.channel === "whatsapp") wa.set(r.id, await this.waTemplates.campaignStatus(tx, a.tenantId, r.id));
      return { data: rows.map((r) => this.view(r, n.get(r.id), wa.get(r.id))) };
    });
  }

  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => {
      const c = await this.find(tx, a.tenantId, id);
      return this.view(c, (await this.counts(tx, a.tenantId, [id])).get(id), c.channel === "whatsapp" ? await this.waTemplates.campaignStatus(tx, a.tenantId, id) : null);
    });
  }

  /** A client's address for a channel, or null. */
  private address(c: { email: string | null; phoneE164: string | null; telegramChatId: string | null; viberUserId: string | null }, channel: CampaignChannel) {
    return channel === "email" ? c.email : channel === "sms" || channel === "whatsapp" ? c.phoneE164 : channel === "telegram" ? c.telegramChatId : c.viberUserId;
  }

  /** May this client get marketing by this channel now? WhatsApp also needs their WhatsApp opt-in (Meta's rule). */
  private may(p: Parameters<typeof consentOf>[0], channel: CampaignChannel, now: number) {
    if (channel === "whatsapp" && !p.optInWhatsapp) return false;
    return consentOf(p, channel, now).ok;
  }

  /**
   * Meta's messaging limit, as it stands (review log #70): the different people the salon may start a WhatsApp message
   * to in a moving 24 hours, outside a customer service window. `recent`: those already sent a template in the last 24
   * hours (counted once, even if they had written; so the count errs on the safe side); `open`: those who wrote in the
   * last 24 hours (inside their window, they don't count).
   */
  private async waRoom(tx: Tx, tenantId: string, now: number) {
    const acct = await tx.waAccount.findFirst({ where: { tenantId, status: "connected", deletedAt: null }, select: { messagingTier: true, qualityRating: true } });
    const since = new Date(now - DAY);
    const recent = await tx.$queryRaw<{ recipient: string }[]>`
      SELECT DISTINCT recipient FROM notification_log
       WHERE tenant_id = ${tenantId}::uuid AND channel = 'whatsapp' AND payload ? 'template' AND status <> 'failed' AND created_at >= ${since}`;
    const open = await tx.$queryRaw<{ external_id: string }[]>`
      SELECT DISTINCT c.external_id FROM conversations c JOIN messages m ON m.conversation_id = c.id
       WHERE c.tenant_id = ${tenantId}::uuid AND c.channel = 'whatsapp' AND m.direction = 'inbound' AND m.created_at >= ${since} AND c.external_id IS NOT NULL`;
    const limit = waDailyLimit(acct?.messagingTier);
    return { limit, tier: acct?.messagingTier ?? null, quality: acct?.qualityRating ?? null, recent: new Set(recent.map((r) => r.recipient)), open: new Set(open.map((r) => r.external_id)) };
  }

  /** The clients a campaign goes to (null: its segment is gone). */
  private async audienceWhere(tx: Tx, tenantId: string, c: { segmentId: string | null; toEveryone: boolean }): Promise<Prisma.ClientWhereInput | null> {
    const sys = this.system(tenantId);
    if (c.segmentId) {
      const seg = await this.clients.segment(tx, tenantId, c.segmentId).catch(() => null);
      return seg ? this.clients.where(tx, sys, seg.filter) : null;
    }
    return c.toEveryone ? this.clients.where(tx, sys, {}) : null;
  }

  /** GET /campaigns/audience: how many it would reach today, before it's sent. */
  audience(a: TenantAuth, q: CampaignAudienceQuery) {
    return this.tx(a, async (tx) => {
      const where = await this.audienceWhere(tx, a.tenantId, { segmentId: q.segmentId ?? null, toEveryone: !q.segmentId });
      if (!where) throw invalid("segmentId", "Segment not found");
      const rows = await tx.client.findMany({ where, select: { email: true, phoneE164: true, telegramChatId: true, viberUserId: true, ...CONSENT_FIELDS }, take: MAX_AUDIENCE });
      const now = Date.now();
      let reachable = 0;
      let consenting = 0;
      for (const r of rows) {
        if (!this.address(r, q.channel)) continue;
        reachable++;
        if (this.may(r, q.channel, now)) consenting++;
      }
      const out = { total: rows.length, reachable, consenting, connected: await this.channelOn(tx, a.tenantId, q.channel) };
      if (q.channel !== "whatsapp" || !out.connected) return out;
      // Meta's daily limit: how many more people the number may start a message to today.
      const room = await this.waRoom(tx, a.tenantId, now);
      return { ...out, whatsapp: { tier: room.tier, quality: room.quality, dailyLimit: Number.isFinite(room.limit) ? room.limit : null, usedToday: room.recent.size } };
    });
  }

  /** Telegram and Viber need the salon's own bot; email and texts have the platform's sender. */
  private async channelOn(tx: Tx, tenantId: string, channel: CampaignChannel) {
    if (channel === "whatsapp") return Boolean(await tx.waAccount.findFirst({ where: { tenantId, status: "connected", deletedAt: null }, select: { id: true } }));
    return channel === "email" || channel === "sms" ? true : Boolean(await this.channels.account(tx, tenantId, channel));
  }

  /** GET /campaigns/:id/recipients: who it went to and how each did. */
  recipients(a: TenantAuth, id: string, q: CampaignRecipientsQuery) {
    return this.tx(a, async (tx) => {
      await this.find(tx, a.tenantId, id);
      const rows = await tx.$queryRaw<
        { id: string; client_id: string; first_name: string; last_name: string | null; recipient: string | null; status: string; error: string | null; sent_at: Date | null; opened_at: Date | null; clicked_at: Date | null }[]
      >`
        SELECT r.id, r.client_id, c.first_name, c.last_name, n.recipient, r.status::text AS status, n.error, r.sent_at, r.opened_at, r.clicked_at
          FROM campaign_recipients r
          JOIN clients c ON c.id = r.client_id
          LEFT JOIN notification_log n ON n.tenant_id = r.tenant_id AND n.dedupe_key = 'campaign:' || r.campaign_id || ':' || r.client_id
         WHERE r.tenant_id = ${a.tenantId}::uuid AND r.campaign_id = ${id}::uuid
         ORDER BY c.first_name, c.last_name NULLS LAST, r.id
         LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`;
      const total = await tx.campaignRecipient.count({ where: { tenantId: a.tenantId, campaignId: id } });
      return {
        data: rows.map((r) => ({
          id: r.id,
          client: { id: r.client_id, name: [r.first_name, r.last_name].filter(Boolean).join(" ") },
          recipient: r.recipient,
          status: r.status,
          error: r.error,
          sentAt: r.sent_at?.toISOString() ?? null,
          openedAt: r.opened_at?.toISOString() ?? null,
          clickedAt: r.clicked_at?.toISOString() ?? null,
        })),
        total,
        page: q.page,
      };
    });
  }

  /* ---------------- changing ---------------- */

  private async change<T>(a: TenantAuth, action: string, id: string | null, fn: (tx: Tx) => Promise<{ out: T; entityId: string; diff?: Prisma.InputJsonValue }>): Promise<T> {
    const r = await this.tx(a, async (tx) => {
      const r = await fn(tx);
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action, entity: "campaign", entityId: r.entityId, ip: a.ip, diff: r.diff });
      return r;
    });
    this.realtime.toTenant(a.tenantId, "campaigns.changed", { id: id ?? r.entityId });
    return r.out;
  }

  private async checkRefs(tx: Tx, tenantId: string, d: CampaignSave) {
    const templateId = d.templateId;
    if (d.channel === "whatsapp") {
      const b = toWaCampaignBody(d.body);
      if (!b.ok) throw invalid("body", b.error);
    }
    if (d.segmentId && !(await tx.segment.findFirst({ where: { tenantId, id: d.segmentId, deletedAt: null }, select: { id: true } }))) throw invalid("segmentId", "Segment not found");
    if (templateId && !(await tx.messageTemplate.findFirst({ where: { tenantId, id: templateId, deletedAt: null }, select: { id: true } }))) throw invalid("templateId", "Template not found");
  }

  private data(d: CampaignSave) {
    return { name: d.name, segmentId: d.segmentId, toEveryone: d.segmentId === null, channel: d.channel, subject: d.subject, body: d.body };
  }

  /** POST /campaigns: a draft. */
  create(a: TenantAuth, d: CampaignSave) {
    return this.change(a, "campaign.create", null, async (tx) => {
      await this.checkRefs(tx, a.tenantId, d);
      const c = await tx.campaign.create({ data: { tenantId: a.tenantId, ...this.data(d), templateId: d.templateId ?? null }, include: { segment: { select: { id: true, name: true, deletedAt: true } } } });
      return { out: this.view(c), entityId: c.id, diff: { name: d.name, channel: d.channel, segmentId: d.segmentId } };
    });
  }

  /** PUT /campaigns/:id: a draft or a scheduled one (it stays scheduled). */
  update(a: TenantAuth, id: string, d: CampaignSave) {
    return this.change(a, "campaign.update", id, async (tx) => {
      const c = await this.lock(tx, a.tenantId, id);
      if (c.status !== "draft" && c.status !== "scheduled") throw new ConflictException({ code: "CAMPAIGN_SENT", message: "A campaign that has gone out can't be changed" });
      await this.checkRefs(tx, a.tenantId, d);
      // A new text (or another channel) for a WhatsApp campaign: its template no longer says it (review log #70).
      if (c.channel === "whatsapp") await this.waTemplates.forgetCampaign(tx, a.tenantId, id, d.channel === "whatsapp" ? d.body : "");
      const out = await tx.campaign.update({
        where: { id },
        data: { ...this.data(d), ...(d.templateId !== undefined ? { templateId: d.templateId } : {}), stats: {} },
        include: { segment: { select: { id: true, name: true, deletedAt: true } } },
      });
      return { out: this.view(out), entityId: id, diff: { name: d.name, channel: d.channel, segmentId: d.segmentId } };
    });
  }

  /** The row, locked for a change (so a send and an edit never cross). */
  private async lock(tx: Tx, tenantId: string, id: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM campaigns WHERE id = ${id}::uuid AND tenant_id = ${tenantId}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (!rows.length) throw notFound();
    return this.find(tx, tenantId, id);
  }

  /** DELETE /campaigns/:id: not while it's going out. A sent one's messages stay in the message log. */
  remove(a: TenantAuth, id: string) {
    return this.change(a, "campaign.delete", id, async (tx) => {
      const c = await this.lock(tx, a.tenantId, id);
      if (c.status === "sending") throw new ConflictException({ code: "CAMPAIGN_SENDING", message: "It's going out now; delete it when it's done" });
      await tx.campaign.update({ where: { id }, data: { deletedAt: new Date() } });
      return { out: { ok: true }, entityId: id, diff: { name: c.name, status: c.status } };
    });
  }

  /** POST /campaigns/:id/send: now, or scheduled for a time to come. */
  async send(a: TenantAuth, id: string, d: CampaignSend, now = Date.now()) {
    const at = d.at ? Date.parse(d.at) : null;
    if (at !== null && at <= now) throw invalid("at", "Pick a time to come");
    if (at !== null && at > now + CAMPAIGN_MAX_AHEAD_DAYS * DAY) throw invalid("at", `At most ${CAMPAIGN_MAX_AHEAD_DAYS} days ahead`);
    const out = await this.change(a, at === null ? "campaign.send" : "campaign.schedule", id, async (tx) => {
      const c = await this.lock(tx, a.tenantId, id);
      if (c.status !== "draft" && c.status !== "scheduled") throw new ConflictException({ code: "CAMPAIGN_SENT", message: "This campaign has gone out already" });
      if (!c.body.trim()) throw invalid("body", "Write the message");
      if (!(await this.audienceWhere(tx, a.tenantId, c))) throw invalid("segmentId", "Its segment was deleted: choose another");
      if (!(await this.channelOn(tx, a.tenantId, c.channel as CampaignChannel))) throw invalid("channel", `Connect ${c.channel === "telegram" ? "Telegram" : c.channel === "whatsapp" ? "WhatsApp" : "Viber"} first (Settings → Channels)`);
      // WhatsApp starts a conversation only with a template Meta approved (review log #70).
      if (c.channel === "whatsapp" && !(await this.waTemplates.campaignApproved(tx, a.tenantId, id)))
        throw new ConflictException({ code: "WA_TEMPLATE_NOT_APPROVED", message: "Meta hasn't approved this campaign's message yet. Send it to Meta and wait for the approval." });
      const u = await tx.campaign.update({
        where: { id },
        data: { status: "scheduled", scheduledAt: new Date(at ?? now), stats: {} },
        include: { segment: { select: { id: true, name: true, deletedAt: true } } },
      });
      return { out: this.view(u), entityId: id, diff: { at: new Date(at ?? now).toISOString() } };
    });
    if (at === null) await this.queueSend(a.tenantId, id);
    return out;
  }

  /** POST /campaigns/:id/whatsapp: its message to Meta for review (a WhatsApp campaign that hasn't gone out). */
  async submitWhatsApp(a: TenantAuth, id: string) {
    const c = await this.tx(a, (tx) => this.find(tx, a.tenantId, id));
    if (c.channel !== "whatsapp") throw invalid("channel", "Only a WhatsApp campaign has a template for Meta");
    if (c.status !== "draft" && c.status !== "scheduled") throw new ConflictException({ code: "CAMPAIGN_SENT", message: "This campaign has gone out already" });
    await this.waTemplates.submitCampaign(a, { id, body: c.body });
    return this.get(a, id);
  }

  /** POST /campaigns/:id/unschedule: back to draft, before its time. */
  unschedule(a: TenantAuth, id: string) {
    return this.change(a, "campaign.unschedule", id, async (tx) => {
      const c = await this.lock(tx, a.tenantId, id);
      if (c.status !== "scheduled") throw new ConflictException({ code: "NOT_SCHEDULED", message: c.status === "draft" ? "It isn't scheduled" : "It has gone out already" });
      const u = await tx.campaign.update({ where: { id }, data: { status: "draft", scheduledAt: null }, include: { segment: { select: { id: true, name: true, deletedAt: true } } } });
      return { out: this.view(u), entityId: id };
    });
  }

  private async queueSend(tenantId: string, id: string) {
    try {
      await this.q?.queue.add("send", { kind: "send", tenantId, id }, { jobId: `campaign-${id}-${Date.now()}` });
    } catch (err) {
      this.log.warn(`campaign ${id} not queued (the minute scan sends it): ${String(err)}`);
    }
  }

  /* ---------------- sending ---------------- */

  /** Every minute: the scheduled campaigns that are due, and any left half-sent. */
  async tick(now = Date.now()): Promise<number> {
    const rows = await this.prisma.$queryRaw<{ tenant_id: string; id: string }[]>`SELECT tenant_id, id FROM app_campaigns_due(${new Date(now)}, 20)`;
    for (const r of rows) await this.dispatch(r.tenant_id, r.id, now);
    return rows.length;
  }

  /**
   * Sends a due campaign: claims it, reads its audience, writes the messages batch by batch and queues them. Safe to run
   * twice or after a stop: a claimed one is skipped, and nothing already written is written again. Never throws.
   */
  async dispatch(tenantId: string, id: string, now = Date.now()): Promise<void> {
    try {
      await this.run(tenantId, id, now);
    } catch (err) {
      this.log.warn(`campaign ${id} not sent: ${String(err)}`);
    }
  }

  private async run(tenantId: string, id: string, now: number) {
    // Claim: a scheduled one that's due, or one left half-sent (no batch for 10 minutes).
    const claim = await withTenant(this.prisma, tenantId, async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM campaigns WHERE id = ${id}::uuid AND tenant_id = ${tenantId}::uuid AND deleted_at IS NULL
           AND ((status = 'scheduled' AND scheduled_at <= ${new Date(now)}) OR (status = 'sending' AND updated_at < ${new Date(now - 10 * 60_000)}))
           FOR UPDATE SKIP LOCKED`;
      if (!rows.length) return null;
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { enabledModules: true, status: true, locale: true } });
      if (!t.enabledModules.includes("notifications") || !["trial", "active", "past_due"].includes(t.status)) return null;
      const c = await this.find(tx, tenantId, id);
      const where = await this.audienceWhere(tx, tenantId, c);
      const back = async (error: NonNullable<CampaignStats["error"]>) => {
        await tx.campaign.update({ where: { id }, data: { status: "draft", scheduledAt: null, stats: { error } } });
        return null;
      };
      if (!where) return back("segment_deleted");
      if (!(await this.channelOn(tx, tenantId, c.channel as CampaignChannel))) return back("channel_off");
      const wa = c.channel === "whatsapp" ? await this.waTemplates.campaignApproved(tx, tenantId, id) : null;
      if (c.channel === "whatsapp" && !wa) return back("template_off");
      const done = new Set((await tx.campaignRecipient.findMany({ where: { tenantId, campaignId: id }, select: { clientId: true } })).map((r) => r.clientId));
      const prev = (c.stats ?? {}) as CampaignStats;
      await tx.campaign.update({ where: { id }, data: { status: "sending", stats: { ...prev, startedAt: prev.startedAt ?? new Date(now).toISOString() } } });
      const ids = (await tx.client.findMany({ where, select: { id: true }, orderBy: { id: "asc" }, take: MAX_AUDIENCE })).map((r) => r.id);
      return { c, ids, locale: messageLocale(t.locale), wa, done };
    });
    this.realtime.toTenant(tenantId, "campaigns.changed", { id });
    if (!claim) return;
    const { c, ids, locale, wa, done } = claim;
    const channel = c.channel as CampaignChannel;
    const tally = { audience: ids.length, noContact: 0, noConsent: 0, queued: 0, waiting: 0 };
    // WhatsApp: the number's limit as Meta has it now, and who may be started a message today (review log #70).
    if (wa) await this.wa.health(tenantId);
    const room = wa ? await withTenant(this.prisma, tenantId, (tx) => this.waRoom(tx, tenantId, now)) : null;
    let left = room ? room.limit - room.recent.size : 0;

    for (let b = 0; b * BATCH < ids.length; b++) {
      const chunk = ids.slice(b * BATCH, (b + 1) * BATCH);
      const queued = await withTenant(
        this.prisma,
        tenantId,
        async (tx) => {
          const salon = await this.consent.identity(tx, tenantId);
          const people = await tx.client.findMany({
            where: { tenantId, id: { in: chunk }, deletedAt: null },
            select: { id: true, firstName: true, lastName: true, email: true, phoneE164: true, telegramChatId: true, viberUserId: true, ...CONSENT_FIELDS },
          });
          const out: string[] = [];
          for (const p of people) {
            const to = this.address(p, channel);
            if (!to) {
              tally.noContact++;
              continue;
            }
            if (!this.may(p, channel, now)) {
              tally.noConsent++;
              continue;
            }
            // Under Meta's limit: someone new to message outside their 24-hour window takes room; with none left they
            // wait for the next pass (each 10 minutes, as room frees up over the moving 24 hours).
            if (room && !done.has(p.id) && !room.open.has(to) && !room.recent.has(to)) {
              if (left <= 0) {
                tally.waiting++;
                continue;
              }
              left--;
              room.recent.add(to);
            }
            await tx.campaignRecipient.createMany({ data: [{ tenantId, campaignId: id, clientId: p.id }], skipDuplicates: true });
            const r = await tx.campaignRecipient.findUniqueOrThrow({ where: { campaignId_clientId: { campaignId: id, clientId: p.id } }, select: { id: true } });
            tally.queued++;
            const vars = { first_name: p.firstName, client_name: [p.firstName, p.lastName].filter(Boolean).join(" "), salon: salon.name };
            const footer = marketingFooter(locale, salon, this.consent.unsubscribeUrl(tenantId, p.id));
            if (wa) {
              // The approved template, with the client's words and their own unsubscribe link (as workflows send it).
              const logId = await this.notify.add(tx, tenantId, {
                event: CAMPAIGN_EVENT,
                channel,
                recipient: to,
                dedupeKey: campaignDedupeKey(id, p.id),
                body: renderTemplate(wa.text, vars),
                clientId: p.id,
                payload: { template: wa.name, language: wa.language, params: waParams(wa.params, vars), buttons: [], ...(wa.link ? { link: this.consent.unsubscribeUrl(tenantId, p.id).split("/unsubscribe/")[1]! } : {}) },
              });
              if (logId) out.push(logId);
              continue;
            }
            const logId = await this.notify.add(tx, tenantId, {
              event: CAMPAIGN_EVENT,
              channel,
              recipient: to,
              dedupeKey: campaignDedupeKey(id, p.id),
              subject: channel === "email" ? renderTemplate(c.subject ?? salon.name, vars) : null,
              body: `${renderTemplate(c.body, vars)}\n\n${footer}`,
              link: this.links.clickUrl(tenantId, r.id),
              clientId: p.id,
            });
            if (logId) out.push(logId);
          }
          await tx.campaign.update({ where: { id }, data: { stats: { ...((c.stats ?? {}) as object), ...tally, startedAt: ((c.stats ?? {}) as CampaignStats).startedAt ?? new Date(now).toISOString() } } });
          return out;
        },
        { timeout: 60_000 },
      );
      for (const logId of queued) await this.notify.kick(tenantId, logId, b * SPACING_MS);
    }

    await withTenant(this.prisma, tenantId, async (tx) => {
      const cur = await tx.campaign.findUniqueOrThrow({ where: { id }, select: { stats: true } });
      // Some wait under WhatsApp's limit: it stays "sending" and is picked up again in 10 minutes.
      if (tally.waiting) await tx.campaign.update({ where: { id }, data: { stats: { ...((cur.stats ?? {}) as object), ...tally } } });
      else await tx.campaign.update({ where: { id }, data: { status: "sent", stats: { ...((cur.stats ?? {}) as object), ...tally, finishedAt: new Date().toISOString() } } });
    });
    this.realtime.toTenant(tenantId, "campaigns.changed", { id });
  }

  /* ---------------- opens and clicks ---------------- */

  /** An open (the pixel) or a click (the link): counted once each; a click counts as an open. Returns the booking page. */
  async track(token: string, kind: "open" | "click"): Promise<string> {
    const home = this.env.BOOKING_URL.replace(/\/$/, "");
    const t = this.links.open(token);
    if (!t) return home;
    try {
      const slug = await withTenant(this.prisma, t.tenantId, async (tx) => {
        const r = await tx.campaignRecipient.findFirst({ where: { tenantId: t.tenantId, id: t.recipientId }, select: { id: true, campaignId: true, openedAt: true, clickedAt: true } });
        if (!r) return null;
        const at = new Date();
        const data = { ...(r.openedAt ? {} : { openedAt: at }), ...(kind === "click" && !r.clickedAt ? { clickedAt: at } : {}) };
        if (Object.keys(data).length) {
          await tx.campaignRecipient.update({ where: { id: r.id }, data });
          this.realtime.toTenant(t.tenantId, "campaigns.changed", { id: r.campaignId });
        }
        return (await tx.tenant.findUniqueOrThrow({ where: { id: t.tenantId }, select: { slug: true } })).slug;
      });
      return slug ? `${home}/b/${slug}` : home;
    } catch (err) {
      this.log.warn(`campaign ${kind} not counted: ${String(err)}`);
      return home;
    }
  }
}
