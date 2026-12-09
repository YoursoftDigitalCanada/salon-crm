import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  Post,
  Query,
} from "@nestjs/common";
import type { Fetch } from "@salon/channels";
import { type PrismaClient, withTenant } from "@salon/db";
import { Public } from "@salon/server-kit";
import type { Redis } from "ioredis";
import { decrypt } from "../../common/crypto";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { FAKE_MAIL_DOWN, fakeChannels } from "../channels/fake";
import { addressOf, type EmailSenderConfig, formatFrom, oneLine, SenderError, senderTransport, type SenderTransport } from "./sender";
import type { Mail } from "./templates";

const BOX = "dev:mail";
/** While set, the salon's own sender is skipped (it just failed): straight to the platform's sender, no waiting on it. */
export const SENDER_COOLDOWN = "mail:sender:cooldown:";
const COOLDOWN_S = 600;

/** Who a mail went out through: recorded with captured mail (dev mailbox, tests) and returned to callers. */
export interface MailSender {
  via: "platform" | "salon";
  provider: "smtp" | "resend" | null;
  from: string;
  replyTo: string | null;
  /** Sent through the platform because the salon's own sender failed (its reason) or was resting after a failure. */
  fallback?: string;
}

const liveFetch: Fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });

/**
 * Outgoing email. MAIL_TRANSPORT=capture keeps mail in Redis (dev + E2E read it via GET /dev/mail);
 * MAIL_TRANSPORT=resend sends through Resend's HTTP API (MOCKED until a Resend key is set).
 *
 * Phase 18B: mail to a salon's clients goes through sendAsSalon, which uses the salon's own sender (Settings →
 * Channels → Email sender) when it has one. Account mail (sign-in, invitations, billing, alerts to the team) keeps
 * using send(), the platform's sender.
 */
@Injectable()
export class MailService {
  private readonly log = new Logger("Mail");
  /** The salon senders' SMTP and Resend calls (the local stand-in with CHANNELS_MODE=fake). */
  readonly transport: SenderTransport;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
  ) {
    const fake = env.CHANNELS_MODE === "fake";
    this.transport = senderTransport({ fake, redis, fetch: fake ? fakeChannels(redis) : liveFetch, deadlineMs: env.SMTP_SEND_DEADLINE_MS });
  }

  /** Keeps a mail in the dev mailbox. Attachments as name and size only: the dev mailbox lives in Redis. */
  private async capture(mail: Mail, sender: MailSender) {
    const attachments = mail.attachments?.map((f) => ({
      filename: f.filename,
      size: Buffer.byteLength(f.content, "base64"),
    }));
    await this.redis
      .multi()
      .lpush(BOX, JSON.stringify({ ...mail, subject: oneLine(mail.subject), attachments, sender, at: new Date().toISOString() }))
      .ltrim(BOX, 0, 499)
      .exec();
  }

  /** The platform's sender. `fromName` replaces the display name of MAIL_FROM (the address stays the platform's). */
  async send(mail: Mail, opts: { fromName?: string; replyTo?: string | null; fallback?: string } = {}): Promise<MailSender> {
    const from = opts.fromName ? formatFrom(opts.fromName, addressOf(this.env.MAIL_FROM)) : this.env.MAIL_FROM;
    const sender: MailSender = { via: "platform", provider: null, from, replyTo: opts.replyTo ?? null, ...(opts.fallback ? { fallback: opts.fallback } : {}) };
    if (this.env.MAIL_TRANSPORT === "capture") {
      await this.capture(mail, sender);
      this.log.log(`captured "${oneLine(mail.subject)}" → ${mail.to}`);
      return sender;
    }
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [mail.to],
        subject: oneLine(mail.subject),
        html: mail.html,
        text: mail.text,
        ...(sender.replyTo ? { reply_to: sender.replyTo } : {}),
        attachments: mail.attachments,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return sender;
  }

  /** Mail never blocks or fails a request; failures are logged (a resend option exists for the user). */
  sendInBackground(mail: Mail): void {
    this.send(mail).catch((err: unknown) =>
      this.log.error(`send failed (${mail.kind} → ${mail.to}): ${String(err)}`),
    );
  }

  /** The salon's own sender (connected, or failing: it is tried again), with its keys, and the salon's name. */
  async salonSender(tenantId: string): Promise<{ name: string; acct: { id: string; status: string; cfg: EmailSenderConfig } | null }> {
    return withTenant(this.prisma, tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true } });
      const row = await tx.channelAccount.findFirst({ where: { tenantId, channel: "email", status: { in: ["connected", "error"] }, deletedAt: null } });
      if (!row?.configEnc) return { name: t.name, acct: null };
      return { name: t.name, acct: { id: row.id, status: row.status, cfg: JSON.parse(decrypt(this.env.ENCRYPTION_KEY, row.configEnc)) as EmailSenderConfig } };
    });
  }

  /** Records how the salon's sender did: a failure marks it 'error' with the reason (shown in Settings), a success clears it. */
  async markSender(tenantId: string, accountId: string, err: SenderError | null): Promise<void> {
    try {
      if (err) await this.redis.set(SENDER_COOLDOWN + tenantId, "1", "EX", COOLDOWN_S);
      else await this.redis.del(SENDER_COOLDOWN + tenantId);
      await withTenant(this.prisma, tenantId, (tx) =>
        tx.channelAccount.updateMany({
          where: { tenantId, id: accountId, deletedAt: null, ...(err ? {} : { status: "error" }) },
          data: err ? { status: "error", lastError: err.message.slice(0, 500), lastErrorAt: new Date() } : { status: "connected", lastError: null, lastErrorAt: null },
        }),
      );
    } catch (e) {
      this.log.warn(`email sender state not saved for ${tenantId}: ${String(e)}`);
    }
  }

  /**
   * Mail to one of the salon's clients. Through the salon's own sender when it has one; otherwise the platform's
   * sender with the salon's name as the From name (the salon has no contact email of its own to reply to).
   *
   * When the salon's sender fails before the message was taken (refused password or key, server down, domain not
   * verified…) the account is marked failing, the failure is logged without its keys, and this one message goes
   * through the platform's sender instead (with Reply-To the salon's address), so clients still get their booking
   * confirmations; for 10 minutes after, mail goes straight to the platform's sender. When the connection dropped
   * after the message was handed over, it may have arrived: it is NOT sent again (SenderError "ambiguous" is thrown,
   * and the notification log doesn't retry it), so a client never gets the same email twice.
   */
  async sendAsSalon(tenantId: string, mail: Mail, opts: { idempotencyKey?: string } = {}): Promise<MailSender> {
    const { name, acct } = await this.salonSender(tenantId);
    if (!acct) return this.send(mail, { fromName: name });
    const cfg = acct.cfg;
    const replyTo = cfg.replyTo ?? cfg.fromEmail;
    if (await this.redis.exists(SENDER_COOLDOWN + tenantId)) return this.send(mail, { fromName: name, replyTo, fallback: "resting after a failure" });
    let sender: MailSender;
    try {
      sender = await this.deliverAsSalon(cfg, mail, opts.idempotencyKey);
    } catch (e) {
      // Anything else is unexpected, maybe after the message went: treated as "may have arrived", never sent twice.
      const err = e instanceof SenderError ? e : new SenderError("The salon's email sender failed unexpectedly; the message may or may not have arrived.", "ambiguous");
      this.log.warn(`salon sender failed for ${tenantId} (${cfg.provider}, ${err.kind}, ${mail.kind}): ${err.message}`);
      // A refused recipient says nothing about the salon's sender.
      if (err.kind !== "recipient") await this.markSender(tenantId, acct.id, err);
      if (err.delivery === "unknown") throw err;
      return this.send(mail, { fromName: name, replyTo, fallback: err.message });
    }
    if (acct.status !== "connected") await this.markSender(tenantId, acct.id, null);
    return sender;
  }

  /** One mail through the salon's own sender, no fallback (sendAsSalon, the test email). Throws SenderError. */
  async deliverAsSalon(cfg: EmailSenderConfig, mail: Mail, idempotencyKey?: string): Promise<MailSender> {
    await this.transport.send(cfg, mail, idempotencyKey);
    const sender: MailSender = { via: "salon", provider: cfg.provider, from: formatFrom(cfg.fromName, cfg.fromEmail), replyTo: cfg.replyTo };
    // The stand-in sent nothing: keep it in the dev mailbox with the other mail, naming the salon's sender.
    if (this.env.CHANNELS_MODE === "fake") await this.capture(mail, sender);
    this.log.log(`sent "${oneLine(mail.subject)}" → ${mail.to} through the salon's ${cfg.provider} sender`);
    return sender;
  }

  /** sendAsSalon without waiting; failures are logged. */
  sendAsSalonInBackground(tenantId: string, mail: Mail): void {
    this.sendAsSalon(tenantId, mail).catch((err: unknown) =>
      this.log.error(`send failed (${mail.kind} → ${mail.to}): ${String(err)}`),
    );
  }
}

/** Dev/test mailbox. Only mounted when MAIL_TRANSPORT=capture and NODE_ENV is not production. */
@Public()
@Controller("dev/mail")
export class DevMailController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  @Get()
  async list(@Query("to") to?: string, @Query("kind") kind?: string) {
    if (this.env.NODE_ENV === "production" || this.env.MAIL_TRANSPORT !== "capture")
      throw new NotFoundException();
    const raw = await this.redis.lrange(BOX, 0, 499);
    const all = raw.map((r) => JSON.parse(r) as Mail & { at: string });
    return {
      data: all
        .filter(
          (m) => (!to || m.to.toLowerCase() === to.toLowerCase()) && (!kind || m.kind === kind),
        )
        .map(({ html: _html, ...rest }) => rest),
    };
  }

  /**
   * CHANNELS_MODE=fake: makes the stand-in's salon sender for this From address fail ("auth", "unreachable",
   * "ambiguous") or work again (null), to try the fallback. Not in production.
   */
  @Post("sender-down")
  @HttpCode(200)
  async senderDown(@Body() body: { fromEmail?: unknown; mode?: unknown } | undefined) {
    if (this.env.NODE_ENV === "production" || this.env.CHANNELS_MODE !== "fake") throw new NotFoundException();
    const email = typeof body?.fromEmail === "string" ? body.fromEmail.trim().toLowerCase() : "";
    const mode = body?.mode;
    if (!email || !(mode === null || mode === "auth" || mode === "unreachable" || mode === "ambiguous")) throw new NotFoundException();
    if (mode === null) await this.redis.del(FAKE_MAIL_DOWN + email);
    else await this.redis.set(FAKE_MAIL_DOWN + email, mode, "EX", 86_400);
    return { ok: true };
  }
}

@Module({
  providers: [MailService],
  controllers: [DevMailController],
  exports: [MailService],
})
export class MailModule {}
