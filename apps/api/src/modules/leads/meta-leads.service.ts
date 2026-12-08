// Facebook / Instagram Lead Ads (Phase 14, PLAN.md §2F leads, §5.9 integrations provider meta_leads, §6 "Webhooks in
// /webhooks/meta-leads" — served at /hooks/meta-leads, the repo's convention for provider webhooks).
//
// Connecting (Integrations page, `integrations.manage`): the page runs Facebook Login with the platform's Meta app (as
// WhatsApp's Embedded Signup does in Phase 11) and sends us the code and the Page the owner picked. We exchange the code
// for the person's token, make it long-lived, read their Pages (each with its Page token), install our app on the
// chosen Page for `leadgen` webhooks, and keep the Page token encrypted in integrations.config_enc (never shown or
// audited). meta_lead_pages maps the Page to the salon; a Page belongs to one salon.
//
// Meta's webhook (public, let in by the app secret's signature): each leadgen change is answered at once and queued
// (META_LEADS_QUEUE) for the worker, which reads the lead from the Graph API with the salon's Page token
// (apps/worker/src/leads/). One job per salon and leadgen id; the leads table's unique (tenant_id, meta_leadgen_id)
// makes a repeat one lead. A Page no salon has is acknowledged (200) and ignored, so Meta doesn't retry it.
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, UnauthorizedException } from "@nestjs/common";
import { ChannelError, type Fetch } from "@salon/channels";
import { pgErrorCode, PG, type PrismaClient, tenantByMetaPage, withTenant } from "@salon/db";
import { FAKE_META_LEADS_APP, META_LEADS_QUEUE, type MetaLeadJob, type MetaLeadsConnect, type MetaLeadsView } from "@salon/shared";
import { type MetaApp, waVerifyChallenge, waVerifySignature } from "@salon/whatsapp";
import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { decrypt, encrypt } from "../../common/crypto";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { connectionFromUrl } from "../../infra/queues";
import { fakeMetaLeadsGraph } from "./meta-leads.fake";
import { canReadLeads, GRAPH_VERSION, META_LEADS_REQUIRED_SCOPES, metaDebugToken, metaPages, metaSubscribePage, metaUnsubscribePage, metaUserToken, parseLeadgenWebhook } from "./meta-leads.graph";

export const META_LEADS_PROVIDER = "meta_leads";

/** What integrations.config_enc holds for meta_leads, encrypted. */
export interface MetaLeadsSecrets {
  pageId: string;
  pageToken: string;
}

const liveFetch: Fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });

/** BullMQ job ids can't hold ":"; one per salon and leadgen id. */
export const metaLeadJobId = (tenantId: string, leadgenId: string) => `ml_${tenantId}_${leadgenId}`;

/**
 * Only a unique violation on meta_lead_pages.page_id is "this Page is another salon's" (Phase 14 review): the pg
 * adapter names the columns (driverAdapterError.cause.constraint.fields) or the index; Prisma's P2002 its target.
 */
export function isPageTaken(err: unknown): boolean {
  if (pgErrorCode(err) !== PG.uniqueViolation) return false;
  const e = err as { meta?: { target?: unknown; driverAdapterError?: { cause?: { constraint?: { fields?: unknown; index?: unknown } } } } };
  const c = e.meta?.driverAdapterError?.cause?.constraint;
  const fields = Array.isArray(c?.fields) ? c.fields : Array.isArray(e.meta?.target) ? e.meta.target : typeof e.meta?.target === "string" ? [e.meta.target] : [];
  if (fields.length === 1 && String(fields[0]).replace(/"/g, "") === "page_id") return true;
  const index = typeof c?.index === "string" ? c.index : typeof e.meta?.target === "string" ? e.meta.target : "";
  return index === "meta_lead_pages_page_id_key";
}

/** Why the card shows "error": the latest audit row the worker wrote when Facebook refused the token. */
const ERROR_REASONS: Record<string, { code: "META_TOKEN_EXPIRED" | "META_PERMISSION_DENIED"; message: string }> = {
  "meta_leads.token_expired": { code: "META_TOKEN_EXPIRED", message: "Facebook no longer accepts this connection. Connect the Page again." },
  "meta_leads.permission_denied": {
    code: "META_PERMISSION_DENIED",
    message: "Facebook refused to share leads from this Page: the person who connected it may have lost their role on the Page, or the leads permission was removed. Connect the Page again as someone who can advertise on it.",
  },
};

@Injectable()
export class MetaLeadsService implements OnModuleDestroy {
  private readonly log = new Logger("MetaLeads");
  readonly fetch: Fetch;
  private q?: Queue<MetaLeadJob>;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {
    this.fetch = env.CHANNELS_MODE === "fake" ? fakeMetaLeadsGraph(redis) : liveFetch;
  }

  get fake() {
    return this.env.CHANNELS_MODE === "fake";
  }

  /** The leads queue (producer only: the worker runs the jobs). Opened on first use. */
  get queue(): Queue<MetaLeadJob> {
    if (!this.q) {
      this.q = new Queue<MetaLeadJob>(META_LEADS_QUEUE, {
        connection: connectionFromUrl(this.env.REDIS_URL),
        prefix: this.env.QUEUE_PREFIX,
        // A Graph failure is tried again: 5 times, 30 s, 1 min, 2 min… (a bad token is not: the worker marks the
        // integration and finishes the job).
        defaultJobOptions: { attempts: 5, backoff: { type: "exponential", delay: 30_000 }, removeOnComplete: 1000, removeOnFail: 1000 },
      });
      this.q.on("error", (err) => this.log.error(`queue: ${String(err)}`));
    }
    return this.q;
  }

  async onModuleDestroy() {
    await this.q?.close();
  }

  /** The platform's Meta app for Lead Ads, or null when it isn't set up. */
  get app(): (MetaApp & { verifyToken: string }) | null {
    if (this.fake) return { ...FAKE_META_LEADS_APP };
    const { META_APP_ID: appId, META_APP_SECRET: appSecret, META_LEADS_VERIFY_TOKEN: verifyToken } = this.env;
    return appId && appSecret && verifyToken ? { appId, appSecret, verifyToken } : null;
  }

  /** GET /integrations/meta-leads */
  async view(a: TenantAuth): Promise<MetaLeadsView> {
    const app = this.app;
    const { row, page, why } = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => ({
        row: await tx.integration.findFirst({ where: { tenantId: a.tenantId, provider: META_LEADS_PROVIDER, deletedAt: null } }),
        page: await tx.metaLeadPage.findFirst({ where: { tenantId: a.tenantId } }),
        why: await tx.auditLog.findFirst({ where: { tenantId: a.tenantId, entity: "integration", action: { in: Object.keys(ERROR_REASONS) } }, orderBy: { createdAt: "desc" }, select: { action: true } }),
      }),
      { userId: a.userId },
    );
    const status = row?.status === "connected" || row?.status === "error" ? row.status : "disconnected";
    return {
      available: Boolean(app),
      fake: this.fake,
      appId: app?.appId ?? null,
      graphVersion: GRAPH_VERSION,
      status,
      page: status !== "disconnected" && page ? { id: page.pageId, name: page.pageName } : null,
      error: status === "error" ? (ERROR_REASONS[why?.action ?? ""] ?? ERROR_REASONS["meta_leads.token_expired"]!).message : null,
      errorCode: status === "error" ? (ERROR_REASONS[why?.action ?? ""] ?? ERROR_REASONS["meta_leads.token_expired"]!).code : null,
      connectedAt: status !== "disconnected" && row ? row.updatedAt.toISOString() : null,
    };
  }

  private refused(err: unknown): never {
    if (err instanceof BadRequestException || err instanceof NotFoundException) throw err;
    if (err instanceof ChannelError && err.code === "100")
      throw new BadRequestException({ code: "META_LOGIN_EXPIRED", message: "The Facebook sign-in has expired. Connect again." });
    const why = err instanceof Error ? err.message : "no answer";
    throw new BadRequestException({ code: "CHANNEL_REJECTED", message: `Facebook didn't accept the connection: ${why}` });
  }

  /** debug_token: valid, issued to our app, with leads_retrieval and pages_manage_metadata. */
  private async checkToken(app: MetaApp, token: string) {
    const c = await metaDebugToken(this.fetch, app, token);
    if (!c.isValid) throw new BadRequestException({ code: "META_TOKEN_INVALID", message: "The Facebook sign-in isn't valid any more. Connect again." });
    if (c.appId !== app.appId) throw new BadRequestException({ code: "META_TOKEN_WRONG_APP", message: "That Facebook sign-in wasn't made for this app. Connect again from this page." });
    const missing = META_LEADS_REQUIRED_SCOPES.filter((s) => !c.scopes.includes(s));
    if (missing.length)
      throw new BadRequestException({ code: "META_SCOPES_MISSING", message: `Facebook didn't grant the permissions Lead Ads needs (${missing.join(", ")}). Connect again and allow them.` });
  }

  /** POST /integrations/meta-leads */
  async connect(a: TenantAuth, d: MetaLeadsConnect): Promise<MetaLeadsView> {
    const app = this.app;
    if (!app) throw new BadRequestException({ code: "META_NOT_SET_UP", message: "Facebook Lead Ads isn't set up on this server yet." });
    let page;
    try {
      // The browser's token must be ours (issued to META_APP_ID) and carry the Lead Ads permissions (Phase 14 review).
      if (d.accessToken) await this.checkToken(app, d.accessToken);
      const userToken = await metaUserToken(this.fetch, app, d);
      if (!d.accessToken) await this.checkToken(app, userToken);
      page = (await metaPages(this.fetch, userToken)).find((p) => p.id === d.pageId);
      if (!page) throw new BadRequestException({ code: "META_PAGE_NOT_FOUND", message: "That Facebook Page isn't one you manage. Connect again and pick it.", fields: { pageId: ["Pick a Page you manage"] } });
      if (!canReadLeads(page))
        throw new BadRequestException({
          code: "META_PAGE_NO_ADVERTISE",
          message: "You can't advertise on this Facebook Page, so its leads can't be read. Ask a Page admin to give you the Advertise task, or connect as someone who has it.",
          fields: { pageId: ["You need the Advertise task on this Page"] },
        });
      await metaSubscribePage(this.fetch, page.accessToken, page.id);
    } catch (err) {
      this.refused(err);
    }
    const secrets = encrypt(this.env.ENCRYPTION_KEY, JSON.stringify({ pageId: page.id, pageToken: page.accessToken } satisfies MetaLeadsSecrets));
    try {
      await withTenant(
        this.prisma,
        a.tenantId,
        async (tx) => {
          await tx.metaLeadPage.deleteMany({ where: { tenantId: a.tenantId } });
          await tx.metaLeadPage.create({ data: { tenantId: a.tenantId, pageId: page.id, pageName: page.name } });
          const data = { configEnc: secrets, status: "connected", deletedAt: null };
          const same = await tx.integration.findFirst({ where: { tenantId: a.tenantId, provider: META_LEADS_PROVIDER } });
          if (same) await tx.integration.update({ where: { id: same.id }, data });
          else await tx.integration.create({ data: { tenantId: a.tenantId, provider: META_LEADS_PROVIDER, ...data } });
          // Never the token.
          await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "meta_leads.connect", entity: "integration", ip: a.ip, diff: { pageId: page.id, pageName: page.name } });
        },
        { userId: a.userId },
      );
    } catch (err) {
      if (isPageTaken(err))
        throw new ConflictException({ code: "META_PAGE_TAKEN", message: "This Facebook Page is connected to another salon on this platform." });
      throw err;
    }
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "integrations" });
    this.realtime.toTenant(a.tenantId, "activity.changed", {});
    return this.view(a);
  }

  /** The salon's Page token, or null (not connected). */
  async secrets(tenantId: string): Promise<MetaLeadsSecrets | null> {
    const row = await withTenant(this.prisma, tenantId, (tx) => tx.integration.findFirst({ where: { tenantId, provider: META_LEADS_PROVIDER, deletedAt: null } }));
    if (!row?.configEnc) return null;
    return JSON.parse(decrypt(this.env.ENCRYPTION_KEY, row.configEnc)) as MetaLeadsSecrets;
  }

  /** DELETE /integrations/meta-leads */
  async disconnect(a: TenantAuth): Promise<MetaLeadsView> {
    const s = await this.secrets(a.tenantId);
    if (s) await metaUnsubscribePage(this.fetch, s.pageToken, s.pageId).catch(() => undefined);
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const page = await tx.metaLeadPage.findFirst({ where: { tenantId: a.tenantId } });
        await tx.metaLeadPage.deleteMany({ where: { tenantId: a.tenantId } });
        await tx.integration.updateMany({ where: { tenantId: a.tenantId, provider: META_LEADS_PROVIDER }, data: { configEnc: null, status: "disconnected" } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "meta_leads.disconnect", entity: "integration", ip: a.ip, diff: { pageId: page?.pageId ?? null, pageName: page?.pageName ?? null } });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "integrations" });
    return this.view(a);
  }

  /** GET /hooks/meta-leads: Meta's handshake when the app's Page webhook is set. */
  challenge(query: Record<string, unknown>): string {
    const app = this.app;
    const c = app ? waVerifyChallenge(query, app.verifyToken) : null;
    if (c === null) throw new UnauthorizedException();
    return c;
  }

  /** POST /hooks/meta-leads: signed with the app secret over the exact bytes; each leadgen change is queued. */
  async hook(raw: Buffer | undefined, signature: string | undefined, body: unknown): Promise<{ queued: number; ignored: number }> {
    const app = this.app;
    if (!app || !raw || !waVerifySignature(app.appSecret, raw, signature)) throw new UnauthorizedException();
    let queued = 0;
    let ignored = 0;
    const tenants = new Map<string, string | null>();
    for (const c of parseLeadgenWebhook(body)) {
      if (!tenants.has(c.pageId)) tenants.set(c.pageId, await tenantByMetaPage(this.prisma, c.pageId));
      const tenantId = tenants.get(c.pageId);
      if (!tenantId) {
        ignored++;
        continue;
      }
      const job: MetaLeadJob = { tenantId, pageId: c.pageId, leadgenId: c.leadgenId, formId: c.formId, createdTime: c.createdTime };
      // The job id is fixed per salon and lead, so a re-sent webhook alone would leave a failed job (kept, removeOnFail)
      // failed: it is tried again instead (Phase 14 review). A completed one stays; the leads table's unique
      // (tenant_id, meta_leadgen_id) is the real dedupe.
      const jobId = metaLeadJobId(tenantId, c.leadgenId);
      const old = await this.queue.getJob(jobId);
      if (old && (await old.isFailed())) await old.retry("failed");
      else await this.queue.add("lead", job, { jobId });
      queued++;
    }
    return { queued, ignored };
  }
}
