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

const BOX = "dev:sms";

export interface Sms {
  /** E.164. */
  to: string;
  text: string;
  /** Machine-readable kind, kept with captured messages for tests and the dev outbox. */
  kind: string;
  tenantId: string | null;
}

/**
 * Outgoing text messages, the same shape as MailService. Only SMS_TRANSPORT=capture exists now: messages are kept in
 * Redis and read through GET /dev/sms. MOCKED: real sending needs an SMS provider account (MSG91 or Twilio, PLAN.md §16).
 */
@Injectable()
export class SmsService {
  private readonly log = new Logger("Sms");

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async send(sms: Sms): Promise<void> {
    await this.redis
      .multi()
      .lpush(BOX, JSON.stringify({ ...sms, at: new Date().toISOString() }))
      .ltrim(BOX, 0, 499)
      .exec();
    this.log.log(`captured ${sms.kind} → ${sms.to.slice(0, -4)}****`);
  }
}

/** Dev/test outbox. Answers only with SMS_TRANSPORT=capture outside production. */
@Public()
@Controller("dev/sms")
export class DevSmsController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  @Get()
  async list(@Query("to") to?: string, @Query("kind") kind?: string) {
    if (this.env.NODE_ENV === "production" || this.env.SMS_TRANSPORT !== "capture")
      throw new NotFoundException();
    const all = (await this.redis.lrange(BOX, 0, 499)).map(
      (r) => JSON.parse(r) as Sms & { at: string },
    );
    return { data: all.filter((m) => (!to || m.to === to) && (!kind || m.kind === kind)) };
  }
}

@Module({ providers: [SmsService], controllers: [DevSmsController], exports: [SmsService] })
export class SmsModule {}
