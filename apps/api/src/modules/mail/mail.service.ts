import {
  Controller,
  Get,
  Inject,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  Query,
} from "@nestjs/common";
import { Public } from "@salon/server-kit";
import type { Redis } from "ioredis";
import type { Env } from "../../env";
import { ENV, REDIS } from "../../infra/infra.module";
import type { Mail } from "./templates";

const BOX = "dev:mail";

/**
 * Outgoing email. MAIL_TRANSPORT=capture keeps mail in Redis (dev + E2E read it via GET /dev/mail);
 * MAIL_TRANSPORT=resend sends through Resend's HTTP API (MOCKED until a Resend key is set).
 */
@Injectable()
export class MailService {
  private readonly log = new Logger("Mail");

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async send(mail: Mail): Promise<void> {
    if (this.env.MAIL_TRANSPORT === "capture") {
      // Attachments are kept as name and size only: the dev mailbox lives in Redis.
      const attachments = mail.attachments?.map((f) => ({
        filename: f.filename,
        size: Buffer.byteLength(f.content, "base64"),
      }));
      await this.redis
        .multi()
        .lpush(BOX, JSON.stringify({ ...mail, attachments, at: new Date().toISOString() }))
        .ltrim(BOX, 0, 499)
        .exec();
      this.log.log(`captured "${mail.subject}" → ${mail.to}`);
      return;
    }
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: this.env.MAIL_FROM,
        to: [mail.to],
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        attachments: mail.attachments,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }

  /** Mail never blocks or fails a request; failures are logged (a resend option exists for the user). */
  sendInBackground(mail: Mail): void {
    this.send(mail).catch((err: unknown) =>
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
}

@Module({
  providers: [MailService],
  controllers: [DevMailController],
  exports: [MailService],
})
export class MailModule {}
