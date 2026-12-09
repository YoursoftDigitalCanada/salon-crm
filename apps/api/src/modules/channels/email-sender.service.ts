// Settings → Channels → Email sender (Phase 18B): the salon's own address for the emails its clients get, through its
// own SMTP server or Resend account. The keys are checked when saved (SMTP: connect, sign in, quit; Resend: the From
// domain is verified), kept encrypted like the other channels' (channel_accounts.config_enc), and never shown again,
// logged or audited. Sending is MailService.sendAsSalon.
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import type { EmailSenderInput } from "@salon/shared";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { decrypt, encrypt } from "../../common/crypto";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { MailService, SENDER_COOLDOWN } from "../mail/mail.service";
import { type EmailSenderConfig, SenderError } from "../mail/sender";
import { mails } from "../mail/templates";

/** What Settings shows: the provider and the From address, never a password or key. */
export interface EmailSenderView {
  connected: boolean;
  provider: "smtp" | "resend" | null;
  fromEmail: string | null;
  /** connected, or error: the last send failed (lastError says why); it is still tried, and the platform sends meanwhile. */
  status: "connected" | "error" | null;
  lastError: string | null;
  lastErrorAt: string | null;
  connectedAt: string | null;
}

@Injectable()
export class EmailSenderService {
  private readonly log = new Logger("EmailSender");

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  /** GET /channels/email */
  async view(a: TenantAuth): Promise<EmailSenderView> {
    const row = await withTenant(this.prisma, a.tenantId, (tx) => tx.channelAccount.findFirst({ where: { tenantId: a.tenantId, channel: "email", status: { in: ["connected", "error"] }, deletedAt: null } }), { userId: a.userId });
    const cfg = row?.configEnc ? (JSON.parse(decrypt(this.env.ENCRYPTION_KEY, row.configEnc)) as EmailSenderConfig) : null;
    if (!row || !cfg) return { connected: false, provider: null, fromEmail: null, status: null, lastError: null, lastErrorAt: null, connectedAt: null };
    return {
      connected: true,
      provider: cfg.provider,
      fromEmail: cfg.fromEmail,
      status: row.status === "error" ? "error" : "connected",
      lastError: row.lastError,
      lastErrorAt: row.lastErrorAt?.toISOString() ?? null,
      connectedAt: row.createdAt.toISOString(),
    };
  }

  private refused(err: unknown): never {
    if (err instanceof SenderError) throw new BadRequestException({ code: err.kind === "unreachable" ? "SENDER_UNREACHABLE" : "SENDER_REJECTED", message: err.message });
    throw err;
  }

  /** PUT /channels/email: check the keys with the provider, then keep them (replacing the old sender). */
  async connect(a: TenantAuth, d: EmailSenderInput): Promise<EmailSenderView> {
    const base = { channel: "email" as const, fromName: d.fromName, fromEmail: d.fromEmail, replyTo: d.replyTo ?? null };
    const draft: EmailSenderConfig =
      d.provider === "smtp"
        ? { ...base, provider: "smtp", host: d.host, port: d.port, security: d.security, user: d.user, password: d.password }
        : { ...base, provider: "resend", apiKey: d.apiKey, domainChecked: false };
    let cfg: EmailSenderConfig;
    try {
      cfg = await this.mail.transport.check(draft);
    } catch (err) {
      this.log.warn(`email sender check failed for ${a.tenantId} (${d.provider}): ${err instanceof SenderError ? err.message : "unexpected error"}`);
      this.refused(err);
    }
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        // The old account (if any) is kept, soft-deleted and without its keys, as the other channels do.
        await tx.channelAccount.updateMany({ where: { tenantId: a.tenantId, channel: "email", deletedAt: null }, data: { status: "disconnected", configEnc: null, deletedAt: new Date() } });
        await tx.channelAccount.create({ data: { tenantId: a.tenantId, channel: "email", status: "connected", configEnc: encrypt(this.env.ENCRYPTION_KEY, JSON.stringify(cfg)) } });
        // Never the keys: who sends, and from what address.
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "channels.connect", entity: "channel_account", ip: a.ip, diff: { channel: "email", provider: cfg.provider, account: cfg.fromEmail } });
      },
      { userId: a.userId },
    );
    await this.redis.del(SENDER_COOLDOWN + a.tenantId);
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    return this.view(a);
  }

  /** DELETE /channels/email: the keys are dropped; client emails go through the platform's sender again. */
  async disconnect(a: TenantAuth): Promise<EmailSenderView> {
    const count = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const r = await tx.channelAccount.updateMany({ where: { tenantId: a.tenantId, channel: "email", deletedAt: null }, data: { status: "disconnected", configEnc: null, deletedAt: new Date() } });
        if (r.count) await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "channels.disconnect", entity: "channel_account", ip: a.ip, diff: { channel: "email" } });
        return r.count;
      },
      { userId: a.userId },
    );
    if (!count) throw new NotFoundException({ code: "NOT_FOUND", message: "No email sender is connected" });
    await this.redis.del(SENDER_COOLDOWN + a.tenantId);
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    return this.view(a);
  }

  /**
   * POST /channels/email/test: one email through the salon's own sender to the signed-in user's own address. No
   * fallback: the point is to see the sender work. A failure marks the sender failing; a success clears it.
   */
  async test(a: TenantAuth): Promise<{ sent: true; to: string }> {
    const { name, acct } = await this.mail.salonSender(a.tenantId);
    if (!acct) throw new ConflictException({ code: "NOT_CONNECTED", message: "Connect an email sender first" });
    const to = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => (await tx.membership.findFirst({ where: { tenantId: a.tenantId, userId: a.userId, status: "active" }, select: { user: { select: { email: true } } } }))?.user.email ?? null,
      { userId: a.userId },
    );
    if (!to) throw new ConflictException({ code: "NO_EMAIL", message: "Your account has no email address" });
    const body = `This is a test email from ${name}, sent through ${acct.cfg.provider === "smtp" ? "your SMTP server" : "your Resend account"} from ${acct.cfg.fromEmail}.\n\nYour clients' booking confirmations, reminders and receipts now come from this address.`;
    try {
      await this.mail.deliverAsSalon(acct.cfg, mails.message("sender_test", to, name, `Test email from ${name}`, body, null, null), `sender-test-${acct.id}-${Date.now()}`);
    } catch (err) {
      const e = err instanceof SenderError ? err : new SenderError("The email sender failed.", "unreachable");
      this.log.warn(`test email failed for ${a.tenantId} (${acct.cfg.provider}, ${e.kind}): ${e.message}`);
      if (e.kind !== "recipient") await this.mail.markSender(a.tenantId, acct.id, e);
      this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
      this.refused(e);
    }
    await this.mail.markSender(a.tenantId, acct.id, null);
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    return { sent: true, to };
  }
}
