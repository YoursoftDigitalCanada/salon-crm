// Phase 18F: Settings → Messaging rules (packages/shared messaging-rules.ts). A small layer in front of the sending,
// kept apart from NotifyService.send() so the channels can change underneath it:
//
//   gate()   asked by NotifyService.attempt() just before a message goes (under the message's row lock, so a message is
//            decided and sent once however many jobs or restarts pick it up). Only automated client messages are held;
//            RULES_EXEMPT_EVENTS and the team's own messages always go.
//              1. Main switch off: not sent, logged as failed with the reason ("Not sent: …", as an opt-out).
//              2. A text outside the SMS hours: waits in the queue (status queued, next_attempt_at = the next start;
//                 a delayed job, and app_notifications_waiting() queues it again after a restart) and is decided again
//                 then, consent and all. Except: RULES_URGENT_EVENTS (the 1-hour reminder, running late, a waitlist
//                 offer) go now, as they are only of use now; and for a message about a visit that starts before the
//                 hours open again, a change to the visit (RULES_VISIT_CHANGE_EVENTS) goes now (the client must know
//                 before they come) while anything else (the 24-hour reminder) is not sent, with the reason.
//              3. The text limits: counted in Redis in one Lua step (all the counters or none, refused at the limit),
//                 so parallel sends can't pass a limit; given back when the provider refuses the text. Over a limit:
//                 not sent, with the reason. Redis down: the message waits and is tried again (never over-sent).
//   byDay()  asked where booking messages, reminders, waitlist offers, workflow messages and review requests pick their
//            channels: the day's channels in the owner's order (see byDay).
import { Inject, Injectable, Logger } from "@nestjs/common";
import { createHash } from "node:crypto";
import { type Channel, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import {
  MESSAGING_RULES_DEFAULTS,
  type MessagingRules,
  messagingRulesSchema,
  type MessagingRulesView,
  RULES_EXEMPT_EVENTS,
  RULES_URGENT_EVENTS,
  RULES_VISIT_CHANGE_EVENTS,
} from "@salon/shared";
import { localDate, weekdayOf } from "@salon/domain";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA, REDIS } from "../../infra/infra.module";
import { ChannelsService } from "../channels/channels.service";
import { counterDays, inSmsHours, nextSmsStart } from "./rules-time";

const SETTINGS_AREA = "messaging_rules";
const DAY_S = 2 * 86_400;
const WEEK_S = 9 * 86_400;

/** All the counters or none: refused (the 1-based index of the full one) when one is at its limit, else each counted. */
const CONSUME = `
for i = 1, #KEYS do
  local n = tonumber(redis.call('GET', KEYS[i]) or '0')
  if n >= tonumber(ARGV[2 * i]) then return i end
end
for i = 1, #KEYS do
  redis.call('INCR', KEYS[i])
  if redis.call('TTL', KEYS[i]) < 0 then redis.call('EXPIRE', KEYS[i], ARGV[2 * i - 1]) end
end
return 0`;
const RELEASE = `
for i = 1, #KEYS do
  if tonumber(redis.call('GET', KEYS[i]) or '0') > 0 then redis.call('DECR', KEYS[i]) end
end
return 0`;

export type Gate =
  | { act: "send"; release: () => Promise<void> }
  | { act: "skip"; reason: string }
  | { act: "defer"; until: Date; reason: string };
const SEND: Gate = { act: "send", release: async () => undefined };

const has = (list: readonly string[], event: string) => list.includes(event);

/**
 * Is this a message the owner's rules hold: to a client (`toClient`: notify.service clientFacing(), passed in so this
 * file doesn't import NotifyService), and not one they asked for or are answering?
 */
export function automated(event: string, toClient: boolean): boolean {
  return toClient && !has(RULES_EXEMPT_EVENTS, event);
}

/** The salon's rules; anything never saved (or no longer valid) is the default. */
export async function messagingRules(tx: Tx, tenantId: string): Promise<MessagingRules> {
  const s = await tx.tenantSettings.findFirst({ where: { tenantId }, select: { messagingRules: true } });
  const parsed = messagingRulesSchema.safeParse({ ...MESSAGING_RULES_DEFAULTS, ...((s?.messagingRules as object | null) ?? {}) });
  return parsed.success ? parsed.data : MESSAGING_RULES_DEFAULTS;
}

type To = { channel: Channel; recipient: string };

@Injectable()
export class MessagingRulesService {
  private readonly log = new Logger("MessagingRules");

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly channels: ChannelsService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  /* ---------------- Settings → Messaging rules ---------------- */

  private async view(tx: Tx, tenantId: string): Promise<MessagingRulesView> {
    const rules = await messagingRules(tx, tenantId);
    const acct = await this.channels.account(tx, tenantId, "sms");
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    // One text sender per salon (Settings → Channels keeps one connected account per channel): shown, not picked.
    const smsSender = acct?.cfg.channel === "sms" ? { provider: acct.cfg.provider, hint: acct.cfg.provider === "twilio" ? acct.cfg.from : `MSG91 · ${acct.cfg.templateId}` } : null;
    return { ...rules, smsSender, timezone: t.timezone };
  }

  /** GET /messaging/rules */
  get(a: TenantAuth) {
    return withTenant(this.prisma, a.tenantId, (tx) => this.view(tx, a.tenantId), { userId: a.userId });
  }

  /** PUT /messaging/rules (settings.manage): saved whole, audited with what changed from and to. */
  async save(a: TenantAuth, d: MessagingRules) {
    const out = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const before = await messagingRules(tx, a.tenantId);
        const s = await tx.tenantSettings.upsert({
          where: { tenantId: a.tenantId },
          create: { tenantId: a.tenantId, messagingRules: d as unknown as Prisma.InputJsonValue },
          update: { messagingRules: d as unknown as Prisma.InputJsonValue },
          select: { id: true },
        });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: "messaging_rules.update",
          entity: SETTINGS_AREA,
          entityId: s.id,
          diff: { before, after: d } as unknown as Prisma.InputJsonValue,
          ip: a.ip,
        });
        return this.view(tx, a.tenantId);
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: SETTINGS_AREA });
    return out;
  }

  /* ---------------- before a message goes ---------------- */

  /** The zone a message's hours are counted in: its visit's branch, else the salon's; and the visit's start. */
  private async zone(tx: Tx, tenantId: string, appointmentId: string | null) {
    const a = appointmentId ? await tx.appointment.findFirst({ where: { tenantId, id: appointmentId }, select: { startsAt: true, branch: { select: { timezone: true } } } }) : null;
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    return { tz: a?.branch.timezone ?? t.timezone, salonTz: t.timezone, startsAt: a?.startsAt.getTime() ?? null };
  }

  /** May this message go now? See the top of the file. */
  async gate(tx: Tx, tenantId: string, m: { event: string; channel: Channel; clientId: string | null; appointmentId: string | null; recipient: string; toClient: boolean }, now = Date.now()): Promise<Gate> {
    if (!automated(m.event, m.toClient)) return SEND;
    const r = await messagingRules(tx, tenantId);
    if (!r.automatedOn) return { act: "skip", reason: "Not sent: automated messages are turned off (Settings → Messaging rules)" };
    if (m.channel !== "sms") return SEND;
    const z = await this.zone(tx, tenantId, m.appointmentId);
    if (r.smsHours.enabled && !inSmsHours(now, z.tz, r.smsHours.days) && !has(RULES_URGENT_EVENTS, m.event)) {
      const next = nextSmsStart(now, z.tz, r.smsHours.days);
      const visitAhead = z.startsAt !== null && z.startsAt > now ? z.startsAt : null;
      if (next !== null && visitAhead !== null && next >= visitAhead) {
        if (!has(RULES_VISIT_CHANGE_EVENTS, m.event)) return { act: "skip", reason: "Not sent: outside the SMS hours, and the visit is before they start again" };
      } else if (next !== null) {
        return { act: "defer", until: new Date(next), reason: `Waiting for the SMS hours (Settings → Messaging rules)` };
      }
    }
    return this.count(tenantId, r, m, z.salonTz, now);
  }

  /** The text limits: counted once, atomically, or refused. */
  private async count(tenantId: string, r: MessagingRules, m: { clientId: string | null; recipient: string }, tz: string, now: number): Promise<Gate> {
    const c = r.smsCaps;
    const { day, week } = counterDays(now, tz);
    const who = m.clientId ?? createHash("sha256").update(m.recipient).digest("hex").slice(0, 24);
    const limits: { key: string; ttl: number; max: number; reason: string }[] = [];
    if (c.perDay !== null) limits.push({ key: `msgcap:${tenantId}:d:${day}`, ttl: DAY_S, max: c.perDay, reason: `the salon's ${c.perDay} automated texts for today are used up` });
    if (c.perClientDay !== null) limits.push({ key: `msgcap:${tenantId}:c:${who}:d:${day}`, ttl: DAY_S, max: c.perClientDay, reason: `this client has had ${c.perClientDay} automated texts today` });
    if (c.perClientWeek !== null) limits.push({ key: `msgcap:${tenantId}:c:${who}:w:${week}`, ttl: WEEK_S, max: c.perClientWeek, reason: `this client has had ${c.perClientWeek} automated texts this week` });
    if (!limits.length) return SEND;
    const keys = limits.map((l) => l.key);
    const full = Number(await this.redis.eval(CONSUME, keys.length, ...keys, ...limits.flatMap((l) => [l.ttl, l.max])));
    if (full > 0) return { act: "skip", reason: `Not sent: ${limits[full - 1]!.reason} (Settings → Messaging rules)` };
    return {
      act: "send",
      release: async () => {
        await this.redis.eval(RELEASE, keys.length, ...keys).catch((err: unknown) => this.log.warn(`text limit not given back: ${String(err)}`));
      },
    };
  }

  /* ---------------- which channels, by the day ---------------- */

  /**
   * The channels for an automated client message, by the day of the week (in `tz`, else the salon's zone). Precedence:
   *   1. opt-outs and consent: already applied by the caller (a STOP clears the WhatsApp opt-in, so WhatsApp is never
   *      offered; marketing consent is asked again at send and a refused channel isn't swapped for another);
   *   2. the client's own choice: a client who linked the salon's Telegram or Viber bot stays there, on any day that
   *      allows a chat channel at all;
   *   3. the day's order: the first of its chat channels the client can be reached on and the salon has connected
   *      (WhatsApp: the client opted in and the salon's template is approved, so its number is connected; a text: the
   *      salon's own provider or the platform's sender); email only if the day has it;
   *   4. with the schedule off: unchanged (`to` as the caller made it).
   * A day with no channels at all sends nothing that day.
   */
  async byDay<T extends To>(tx: Tx, tenantId: string, to: T[], o: { phone: string | null; whatsapp: boolean; tz?: string; now?: number }): Promise<T[]> {
    const r = await messagingRules(tx, tenantId);
    if (!r.daySchedule.enabled) return to;
    const tz = o.tz ?? (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } })).timezone;
    const day = r.daySchedule.days[weekdayOf(localDate(o.now ?? Date.now(), tz))]!;
    const out: T[] = [];
    const email = to.find((t) => t.channel === "email");
    if (email && day.email) out.push(email);
    if (!day.chat.length) return out;
    const own = to.find((t) => t.channel === "telegram" || t.channel === "viber");
    if (own) return [...out, own];
    for (const ch of day.chat) {
      if (!o.phone) break;
      if (ch === "whatsapp" && o.whatsapp) return [...out, { channel: "whatsapp", recipient: o.phone } as T];
      if (ch === "sms") return [...out, { channel: "sms", recipient: o.phone } as T];
    }
    return out;
  }
}
