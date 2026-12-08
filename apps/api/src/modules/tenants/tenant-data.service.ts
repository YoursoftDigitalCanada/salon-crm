import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { createPrisma, type ExportJob, type PrismaClient, type Tx, withTenant, withUser } from "@salon/db";
import { type DeletedTenant, TENANT_PURGE_DAYS_DEFAULT, type TenantDelete, type TenantReauth } from "@salon/shared";
import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { AuthContext, TenantAuth } from "../../common/auth-context";
import { BruteForceService } from "../../common/brute-force.service";
import { decrypt, verifyPassword } from "../../common/crypto";
import { MembershipCache } from "../../common/membership-cache";
import { RealtimeService } from "../../common/realtime.service";
import { verifyTotp } from "../../common/totp";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { connectionFromUrl } from "../../infra/queues";
import {
  EXPORT_KEEP_DAYS,
  EXPORT_QUEUE,
  EXPORT_STALE_MS,
  EXPORT_TYPE,
  type ExportData,
  type ExportTotals,
  PURGE_QUEUE,
  type PurgeData,
  purgeJobOptions,
  startTenantJobWorkers,
  TenantJobs,
} from "../../ops/tenant-jobs";
import { BillingService } from "../billing/billing.service";
import { MailService } from "../mail/mail.service";
import { mails } from "../mail/templates";
import { PRIVATE_PREFIX, STORAGE, type StorageProvider } from "../storage/storage.provider";

export { SECRET_COLUMN } from "../../ops/tenant-jobs";

const DAY_MS = 86_400_000;
/** The emailed re-authentication code (owners who sign in with Google only): 6 digits, 10 minutes, 5 tries. */
const CODE_TTL_S = 600;
const CODE_TRIES = 5;
const CODE_RESEND_S = 60;

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Export not found" });
const sha256 = (s: string) => createHash("sha256").update(s).digest();

/** Producer side of a queue (the API in production: the tenant jobs runner does the work). */
interface QueueRef<T> {
  queue: Queue<T>;
}

/** Whole-salon exports a salon may start in a day (bf:rl-tenant-export:<tenant>). To be confirmed. */
export const TENANT_EXPORT_LIMIT = { max: 3, windowS: 86_400 };

/**
 * A salon's own data (PLAN.md §L, §7 "Tenant"; Phase 17): the owner's full export as a .zip (every table of the salon
 * as JSON and CSV, plus its stored files) and the salon's deletion: hidden at once (soft delete: tenants.deleted_at, so
 * no one can sign in to it, book on its page or reach its domain), restorable by the owner for TENANT_PURGE_DAYS, then
 * erased for good with its files (purge). Every step is audited; the purge's own record has no salon (it outlives it).
 *
 * Phase 17 review (D50-D60): the work itself (export, purge, daily sweep) is in ops/tenant-jobs.ts and runs in the tenant
 * jobs runner (production), or in this process when TENANT_JOBS_IN_API (the default outside production). Starting an
 * export and deleting the salon need the owner to prove it is them again (password or emailed code, plus 2FA when on).
 */
@Injectable()
export class TenantDataService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("TenantData");
  private exportQ?: QueueRef<ExportData>;
  private purgeQ?: QueueRef<PurgeData>;
  private closeQueues?: () => Promise<void>;
  /** Exports and purges read and delete whole salons: a small pool of its own with a long query budget. */
  private readonly bulk: PrismaClient;
  readonly jobs: TenantJobs;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(STORAGE) private readonly storage: StorageProvider,
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly audit: AuditService,
    private readonly bf: BruteForceService,
    private readonly memberships: MembershipCache,
    private readonly realtime: RealtimeService,
    private readonly billing: BillingService,
    private readonly mail: MailService,
  ) {
    // The worker's login when set (the purge's cross-salon steps need it, D51); row-level security applies the same.
    this.bulk = createPrisma({ url: env.DATABASE_WORKER_URL ?? env.DATABASE_URL, queryTimeoutMs: 300_000, poolMax: 2, applicationName: "salon-api-tenant-data" });
    this.jobs = new TenantJobs({
      prisma,
      bulk: this.bulk,
      storage,
      purgeDays: this.purgeDays,
      encryptionKey: env.ENCRYPTION_KEY,
      googleRevokeUrl: env.GOOGLE_REVOKE_URL,
      cancelSubscription: (provider, id) => this.billing.cancelForPurge(provider, id),
      publish: (tenantId, event, payload) => this.realtime.toTenant(tenantId, event, payload),
      log: this.log,
    });
  }

  get purgeDays(): number {
    return this.env.TENANT_PURGE_DAYS ?? TENANT_PURGE_DAYS_DEFAULT;
  }

  /** The jobs run here too (development, tests), or only in the tenant jobs runner (production default). */
  get jobsInApi(): boolean {
    return this.env.TENANT_JOBS_IN_API ?? this.env.NODE_ENV !== "production";
  }

  onModuleInit() {
    const connection = connectionFromUrl(this.env.REDIS_URL);
    const prefix = this.env.QUEUE_PREFIX;
    if (this.jobsInApi) {
      const w = startTenantJobWorkers(connection, prefix, this.jobs, { log: (m) => this.log.error(m) });
      this.exportQ = { queue: w.exportQueue };
      this.purgeQ = { queue: w.purgeQueue };
      this.closeQueues = () => w.close();
      return;
    }
    const exportQueue = new Queue<ExportData>(EXPORT_QUEUE, { connection, prefix, defaultJobOptions: { attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 } });
    const purgeQueue = new Queue<PurgeData>(PURGE_QUEUE, { connection, prefix });
    exportQueue.on("error", (err) => this.log.error(`${EXPORT_QUEUE} queue: ${String(err)}`));
    purgeQueue.on("error", (err) => this.log.error(`${PURGE_QUEUE} queue: ${String(err)}`));
    this.exportQ = { queue: exportQueue };
    this.purgeQ = { queue: purgeQueue };
    this.closeQueues = async () => {
      await Promise.allSettled([exportQueue.close(), purgeQueue.close()]);
    };
  }

  async onModuleDestroy() {
    await this.closeQueues?.().catch(() => undefined);
    await this.bulk.$disconnect();
  }

  private tx<T>(tenantId: string, userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, tenantId, fn, { userId });
  }

  /* ---------------- proving it is the owner (review item 6) ---------------- */

  private async checkTotp(userId: string, secret: string, code: string): Promise<boolean> {
    // As AuthService.checkTotp: a code is used once (the step is remembered for 2 minutes).
    const step = verifyTotp(secret, code);
    if (step === null) return false;
    const fresh = await this.redis.set(`mfa:used:${userId}:${step}`, "1", "EX", 120, "NX");
    return fresh === "OK";
  }

  private codeKey(userId: string) {
    return `reauth:code:${userId}`;
  }

  /** POST /tenant/reauth-code: a 6-digit code by email, for owners with no password (Google sign-in). */
  async sendReauthCode(a: TenantAuth) {
    const user = await this.prisma.user.findUnique({ where: { id: a.userId }, select: { email: true, name: true, passwordHash: true } });
    if (!user) throw new UnauthorizedException({ code: "UNAUTHORIZED", message: "Sign in again" });
    if (user.passwordHash) throw new ConflictException({ code: "PASSWORD_SET", message: "Use your password to confirm" });
    if ((await this.redis.set(`reauth:sent:${a.userId}`, "1", "EX", CODE_RESEND_S, "NX")) !== "OK")
      throw new HttpException({ code: "RATE_LIMITED", message: "A code was just sent; wait a minute before asking again" }, HttpStatus.TOO_MANY_REQUESTS);
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const key = this.codeKey(a.userId);
    await this.redis.multi().del(key).hset(key, "hash", sha256(code).toString("hex"), "tries", "0").expire(key, CODE_TTL_S).exec();
    const app = this.env.APP_NAME;
    await this.mail.send(
      mails.message(
        "tenant_reauth_code",
        user.email,
        app,
        `Your ${app} confirmation code: ${code}`,
        `Your confirmation code is ${code}.\n\nEnter it to export your salon's data or delete the salon. It works for 10 minutes.\n\nIf you didn't ask for it, someone may be using your account: sign out of every device and contact support.`,
      ),
    );
    await this.audit.record({ tenantId: a.tenantId, userId: a.userId, action: "tenant.reauth_code", entity: "user", entityId: a.userId, ip: a.ip });
    return { sent: true, expiresInS: CODE_TTL_S };
  }

  private async checkEmailCode(userId: string, code: string | undefined): Promise<void> {
    const bad = (message: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { emailCode: [message] } });
    if (!code) throw bad("Enter the code we emailed you");
    const key = this.codeKey(userId);
    const hash = await this.redis.hget(key, "hash");
    if (!hash) throw bad("The code has expired; ask for a new one");
    const ok = timingSafeEqual(Buffer.from(hash, "hex"), sha256(code));
    if (ok) {
      await this.redis.del(key);
      return;
    }
    const tries = await this.redis.hincrby(key, "tries", 1);
    if (tries >= CODE_TRIES) {
      await this.redis.del(key);
      throw bad("Too many wrong codes; ask for a new one");
    }
    throw bad("Wrong code");
  }

  /**
   * The owner proves it is them: their password (or, with none, the emailed code), plus the authenticator app's code
   * when two-factor sign-in is on. Wrong passwords and 2FA codes count toward a 15-minute lock (as sign-in).
   */
  private async reauth(a: TenantAuth, d: TenantReauth, scope: "tenant-delete" | "tenant-export"): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: a.userId }, select: { passwordHash: true, totpSecretEnc: true } });
    if (!user) throw new UnauthorizedException({ code: "UNAUTHORIZED", message: "Sign in again" });
    const limit = { max: 5, windowS: 900 };
    if (user.passwordHash) {
      // Counted before the check, atomically (QA finding 1); a right one is given back (only wrong ones count).
      await this.bf.consume(scope, a.userId, limit);
      if (!d.password || !(await verifyPassword(user.passwordHash, d.password))) {
        throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Wrong password", fields: { password: ["Wrong password"] } });
      }
      await this.bf.release(scope, a.userId);
    } else await this.checkEmailCode(a.userId, d.emailCode);
    if (user.totpSecretEnc) {
      await this.bf.consume(`${scope}-2fa`, a.userId, limit);
      if (!d.code || !(await this.checkTotp(a.userId, decrypt(this.env.ENCRYPTION_KEY, user.totpSecretEnc), d.code))) {
        throw new BadRequestException({ code: "MFA_REQUIRED", message: "Enter the code from your authenticator app", fields: { code: ["Enter the code from your authenticator app"] } });
      }
      await this.bf.release(`${scope}-2fa`, a.userId);
    }
  }

  /** What the dashboard asks for before an export or a deletion, and how long a deleted salon can be restored. */
  private async proofNeeded(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true, totpSecretEnc: true } });
    return { password: Boolean(user?.passwordHash), emailCode: !user?.passwordHash, totp: Boolean(user?.totpSecretEnc) };
  }

  /* ---------------- export ---------------- */

  private out(j: ExportJob) {
    const totals = j.totals as unknown as ExportTotals;
    return { id: j.id, status: j.status, totals, ready: j.status === "completed" && Boolean(j.fileUrl), expired: totals?.expired === true, createdAt: j.createdAt, updatedAt: j.updatedAt };
  }

  /**
   * POST /tenant/export: queue the archive. One at a time: a second request while one runs gets that one back; one
   * queued or running for more than 2 hours (a crashed runner) is marked failed first, so a new one can start.
   */
  async startExport(a: TenantAuth, d: TenantReauth = {}) {
    await this.reauth(a, d, "tenant-export");
    // 3 accepted exports a day per salon (each reads every table into a file; review finding 9), counted only once the
    // proof is accepted so wrong ones don't use the day up; atomic, so parallel requests can't pass it (QA finding 1).
    await this.bf.consume("rl-tenant-export", a.tenantId, TENANT_EXPORT_LIMIT);
    const id = randomUUID();
    const stale = new Date(Date.now() - EXPORT_STALE_MS);
    const { row, fresh, failed } = await this.tx(a.tenantId, a.userId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:tenant-export`}, 0))`;
      const old = await tx.exportJob.findMany({ where: { tenantId: a.tenantId, type: EXPORT_TYPE, status: { in: ["queued", "running"] }, updatedAt: { lt: stale } }, select: { id: true } });
      for (const o of old) {
        await tx.exportJob.update({ where: { id: o.id }, data: { status: "failed", totals: { error: "The export stopped; start a new one" } } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "tenant.export.fail", entity: "export_job", entityId: o.id, ip: a.ip, diff: { error: "stale" } });
      }
      const running = await tx.exportJob.findFirst({ where: { tenantId: a.tenantId, type: EXPORT_TYPE, status: { in: ["queued", "running"] } } });
      if (running) return { row: running, fresh: false, failed: old.map((o) => o.id) };
      const j = await tx.exportJob.create({ data: { id, tenantId: a.tenantId, type: EXPORT_TYPE, params: {} } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "tenant.export.start", entity: "export_job", entityId: id, ip: a.ip });
      return { row: j, fresh: true, failed: old.map((o) => o.id) };
    });
    for (const f of failed) this.realtime.toTenant(a.tenantId, "tenant.export.changed", { id: f, status: "failed" });
    if (!fresh) return this.out(row);
    try {
      await this.exportQ!.queue.add("tenant.export", { tenantId: a.tenantId, userId: a.userId, exportId: id }, { jobId: id });
    } catch (err) {
      this.log.error(`could not queue tenant export ${id}: ${String(err)}`);
      await this.jobs.finishExport(a.tenantId, a.userId, id, "failed", { error: "The export could not be started; try again" });
      throw new ServiceUnavailableException({ code: "UNAVAILABLE", message: "The export could not be started; try again in a minute" });
    }
    return this.out(row);
  }

  async listExports(a: TenantAuth) {
    const rows = await this.tx(a.tenantId, a.userId, (tx) => tx.exportJob.findMany({ where: { tenantId: a.tenantId, type: EXPORT_TYPE }, orderBy: { createdAt: "desc" }, take: 10 }));
    return { data: rows.map((j) => this.out(j)), purgeDays: this.purgeDays, exportKeepDays: EXPORT_KEEP_DAYS, proof: await this.proofNeeded(a.userId) };
  }

  async getExport(a: TenantAuth, id: string) {
    const j = await this.tx(a.tenantId, a.userId, (tx) => tx.exportJob.findFirst({ where: { tenantId: a.tenantId, id, type: EXPORT_TYPE } }));
    if (!j) throw notFound();
    return this.out(j);
  }

  /** The finished archive; each download is audited (all of the salon's data leaving the system). */
  async downloadExport(a: TenantAuth, id: string): Promise<{ body: Buffer; name: string }> {
    const j = await this.tx(a.tenantId, a.userId, (tx) => tx.exportJob.findFirst({ where: { tenantId: a.tenantId, id, type: EXPORT_TYPE } }));
    if (!j?.fileUrl || j.status !== "completed" || !j.fileUrl.startsWith(`${PRIVATE_PREFIX}tenants/${a.tenantId}/`)) throw notFound();
    const body = await this.storage.read(j.fileUrl);
    if (!body) throw notFound();
    await this.audit.record({ tenantId: a.tenantId, userId: a.userId, action: "tenant.export.download", entity: "export_job", entityId: id, ip: a.ip });
    return { body, name: `salon-data-${j.createdAt.toISOString().slice(0, 10)}.zip` };
  }

  /** Builds an export now, in this process (the job's work; tests). */
  runExport(d: ExportData): Promise<void> {
    return this.jobs.runExport(d);
  }

  /* ---------------- deletion ---------------- */

  /**
   * DELETE /tenant: the owner types the salon's slug and proves it is them (password or emailed code, and 2FA). A paid
   * subscription must be cancelled first (Settings → Billing), so nothing is charged for a deleted salon.
   */
  async deleteTenant(a: TenantAuth, d: TenantDelete) {
    const salon = await this.tx(a.tenantId, a.userId, (tx) => tx.tenant.findUnique({ where: { id: a.tenantId }, select: { slug: true, deletedAt: true } }));
    if (!salon || salon.deletedAt) throw new NotFoundException({ code: "NOT_FOUND", message: "Salon not found" });
    if (d.confirm.trim().toLowerCase() !== salon.slug.toLowerCase())
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "That isn't this salon's name", fields: { confirm: [`Type ${salon.slug} to confirm`] } });
    await this.reauth(a, d, "tenant-delete");
    const now = new Date();
    const purgeAfter = new Date(now.getTime() + this.purgeDays * DAY_MS);
    await this.tx(a.tenantId, a.userId, async (tx) => {
      // Review item 17: "incomplete" (a first payment still being confirmed) can still turn into a charge: live too.
      const live = await tx.subscription.findFirst({ where: { tenantId: a.tenantId, status: { in: ["active", "trialing", "past_due", "incomplete"] }, providerSubscriptionId: { not: null }, cancelAtPeriodEnd: false } });
      if (live) throw new ConflictException({ code: "SUBSCRIPTION_ACTIVE", message: "Cancel the salon's subscription first (Settings → Billing), then delete the salon" });
      await tx.tenant.update({ where: { id: a.tenantId }, data: { deletedAt: now } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "tenant.delete", entity: "tenant", entityId: a.tenantId, ip: a.ip, diff: { slug: salon.slug, purgeAfter: purgeAfter.toISOString() } });
    });
    await this.memberships.invalidate(a.tenantId);
    this.realtime.toTenant(a.tenantId, "tenant.deleted", { purgeAfter: purgeAfter.toISOString() });
    await this.schedulePurge(a.tenantId, purgeAfter.getTime() - now.getTime());
    return { deletedAt: now, purgeAfter, restoreUntil: purgeAfter, purgeDays: this.purgeDays };
  }

  private async schedulePurge(tenantId: string, delayMs: number) {
    try {
      await this.purgeQ!.queue.remove(`purge-${tenantId}`).catch(() => undefined);
      await this.purgeQ!.queue.add("tenant.purge", { tenantId }, purgeJobOptions(tenantId, delayMs));
    } catch (err) {
      // The salon is already hidden; the daily sweep purges it anyway when its window is over (D52).
      this.log.error(`could not schedule the purge of ${tenantId}: ${String(err)}`);
    }
  }

  /** GET /me/deleted-tenants: the salons this person owns that are deleted and still within their restore window. */
  async listDeleted(a: AuthContext): Promise<{ data: DeletedTenant[]; purgeDays: number }> {
    const owned = await withUser(this.prisma, a.userId, (tx) => tx.membership.findMany({ where: { userId: a.userId, role: "owner", status: "active" }, select: { tenantId: true } }));
    const now = Date.now();
    const data: DeletedTenant[] = [];
    for (const { tenantId } of owned) {
      const t = await withTenant(this.prisma, tenantId, (tx) => tx.tenant.findUnique({ where: { id: tenantId }, select: { id: true, name: true, slug: true, deletedAt: true } }), { userId: a.userId });
      if (!t?.deletedAt) continue;
      const until = t.deletedAt.getTime() + this.purgeDays * DAY_MS;
      if (until <= now) continue;
      data.push({ id: t.id, name: t.name, slug: t.slug, deletedAt: t.deletedAt.toISOString(), restoreUntil: new Date(until).toISOString() });
    }
    data.sort((x, y) => y.deletedAt.localeCompare(x.deletedAt));
    return { data, purgeDays: this.purgeDays };
  }

  /** POST /me/tenants/:id/restore: the owner takes the deletion back before the window ends (410 after it). */
  async restoreTenant(a: AuthContext, tenantId: string) {
    const restored = await withTenant(
      this.prisma,
      tenantId,
      async (tx) => {
        const m = await tx.membership.findUnique({ where: { tenantId_userId: { tenantId, userId: a.userId } } });
        const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { deletedAt: true } });
        if (!t || !m) throw new NotFoundException({ code: "NOT_FOUND", message: "Salon not found" });
        if (m.role !== "owner" || m.status !== "active") throw new ForbiddenException({ code: "FORBIDDEN", message: "Only the salon's owner can restore it" });
        if (!t.deletedAt) throw new ConflictException({ code: "NOT_DELETED", message: "This salon isn't deleted" });
        // Review item 7 / QA: the window is the server's to keep; once it is over the salon waits for its purge.
        if (t.deletedAt.getTime() + this.purgeDays * DAY_MS <= Date.now())
          throw new GoneException({ code: "RESTORE_WINDOW_OVER", message: `This salon was deleted more than ${this.purgeDays} days ago and can't be restored` });
        await tx.tenant.update({ where: { id: tenantId }, data: { deletedAt: null } });
        await this.audit.write(tx, { tenantId, userId: a.userId, action: "tenant.restore", entity: "tenant", entityId: tenantId, ip: a.ip, diff: { deletedAt: t.deletedAt.toISOString() } });
        return true;
      },
      { userId: a.userId },
    );
    await this.memberships.invalidate(tenantId);
    await this.purgeQ!.queue.remove(`purge-${tenantId}`).catch((err: unknown) => this.log.error(`could not cancel the purge of ${tenantId}: ${String(err)}`));
    return { restored };
  }

  /** Erases a deleted salon whose window is over (ops/tenant-jobs.ts TenantJobs.purge); not due or restored: nothing. */
  purge(tenantId: string, now = new Date()): Promise<{ purged: boolean; files: number }> {
    return this.jobs.purge(tenantId, now);
  }
}
