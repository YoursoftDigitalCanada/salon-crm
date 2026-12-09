// The team's WhatsApp bot (Phase 11, PLAN.md §2I "Owner/staff bot"; review log #69), on the salon's own number.
// - Linking: a team member asks for a one-time code (Settings → Notifications) and sends "LINK <code>" from their phone
//   to the salon's number. That proves the number is theirs and is their opt-in to the salon's messages, which Meta
//   requires (as Pronto links an owner chat only by a one-time, single-use token, never by a bare /start). The code is
//   kept hashed, runs out after 15 minutes and works once.
// - Messages the bot starts (Meta allows only approved templates for those): the morning summary for owners and
//   managers (08:00–11:00 in the salon's zone), each stylist's schedule for tomorrow (18:00–21:00), and new bookings
//   (EventsService.toOwners). Each only when that member wants it and the salon's template for it is approved.
// - What a linked member writes, when it is a command ("today", "tomorrow", "done", "late 10", "help", "stop", in
//   English or their language), is answered as free text (they have just written, so Meta's 24 hours are open), with
//   their own permissions: a stylist sees and changes only their own appointments. Anything else goes on as an
//   ordinary message (the Inbox, the AI).
import { createHash, randomInt } from "node:crypto";
import { ConflictException, HttpException, Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import {
  localDate,
  localToInstant,
  messageLocale,
  type MessageLocale,
  parseTeamCommand,
  renderTemplate,
  scheduleLine,
  TEAM_BOT_REPLIES,
  TEAM_CODE_ALPHABET,
  TEAM_CODE_LENGTH,
  TEAM_CODE_MINUTES,
  TEAM_LATE_MAX,
  waParams,
} from "@salon/domain";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { WaIncoming } from "@salon/whatsapp";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { MembershipCache } from "../../common/membership-cache";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { type OpenQueue, openQueue } from "../../infra/queues";
import { AppointmentsService } from "../appointments/appointments.service";
import { EventsService, visitWhen } from "../messaging/events.service";
import { NotifyService } from "../messaging/notify.service";
import { WaTemplatesService } from "./wa-templates.service";
import { NotifyUserService } from "../notify-user/notify-user.service";
import { ChannelsService } from "../channels/channels.service";
import { waConnection } from "./wa-provider";

const QUEUE = "team-bot";
const EVERY_MS = 15 * 60_000;
const HOUR = 3_600_000;
/** The morning summary goes from 08:00 to 11:00 local; tomorrow's schedules from 18:00 to 21:00 (a member who links in
 * the afternoon doesn't get a "good morning"). */
const SUMMARY = [8 * 60, 11 * 60] as const;
const SCHEDULE = [18 * 60, 21 * 60] as const;
/** The event the bot's free-text answers are logged under. */
export const TEAM_BOT_EVENT = "team_bot";
const OPEN = ["pending", "confirmed", "checked_in", "in_progress"] as const;

const hashCode = (tenantId: string, code: string) => createHash("sha256").update(`team-link:${tenantId}:${code.toUpperCase()}`).digest("hex");
const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const minutesNow = (now: number, tz: string) => {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
  return Number(p.find((x) => x.type === "hour")!.value) * 60 + Number(p.find((x) => x.type === "minute")!.value);
};

@Injectable()
export class TeamBotService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("TeamBot");
  private q?: OpenQueue<Record<string, never>>;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly notify: NotifyService,
    private readonly waTemplates: WaTemplatesService,
    private readonly appointments: AppointmentsService,
    private readonly events: EventsService,
    private readonly members: MembershipCache,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly notifier: NotifyUserService,
    private readonly channels: ChannelsService,
  ) {}

  async onModuleInit() {
    this.q = openQueue<Record<string, never>>(this.env, QUEUE, () => this.tick().then(() => undefined), this.log);
    try {
      await this.q.queue.upsertJobScheduler("team-bot-tick", { every: EVERY_MS }, { name: "tick", data: {} });
    } catch (err) {
      this.log.warn(`team bot not scheduled: ${String(err)}`);
    }
  }

  async onModuleDestroy() {
    await this.q?.close();
  }

  /* ---------------- the member's own settings ---------------- */

  /**
   * The salon's WhatsApp number the team writes to: Meta's, or (Phase 18E) the Twilio sender when it is a number. A
   * Twilio Messaging Service names no number a member could write to, so the team bot isn't offered then.
   */
  private async number(tx: Tx, tenantId: string): Promise<{ displayNumber: string } | null> {
    const c = await waConnection(tx, tenantId);
    if (c?.provider === "meta") return tx.waAccount.findUniqueOrThrow({ where: { id: c.id }, select: { displayNumber: true } });
    if (c?.provider !== "twilio") return null;
    const tw = await this.channels.waTwilio(tx, tenantId);
    return tw?.cfg.from.startsWith("+") ? { displayNumber: tw.cfg.from } : null;
  }

  /** GET /me/whatsapp-alerts */
  view(a: TenantAuth) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const acct = await this.number(tx, a.tenantId);
        const row = await tx.teamWhatsapp.findUnique({ where: { membershipId: a.membershipId } });
        return {
          available: Boolean(acct),
          number: acct?.displayNumber ?? null,
          linked: row?.linkedAt ? { phone: row.phoneE164!, at: row.linkedAt.toISOString() } : null,
          dailySummary: row?.dailySummary ?? true,
          newBookings: row?.newBookings ?? true,
          schedule: row?.schedule ?? true,
          lowStock: row?.lowStock ?? true,
          // What this member can get: the summary and new bookings are the owner's and managers'; a schedule needs a
          // staff profile of their own.
          canSummary: a.role === "owner" || a.role === "manager",
          canSchedule: Boolean(a.staffId),
        };
      },
      { userId: a.userId },
    );
  }

  /** POST /me/whatsapp-alerts/code: a new one-time code to send from the member's phone (any earlier one stops working). */
  code(a: TenantAuth) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const acct = await this.number(tx, a.tenantId);
        if (!acct) throw new ConflictException({ code: "WHATSAPP_NOT_CONNECTED", message: "Connect the salon's WhatsApp first (Settings → Channels)" });
        const code = Array.from({ length: TEAM_CODE_LENGTH }, () => TEAM_CODE_ALPHABET[randomInt(TEAM_CODE_ALPHABET.length)]).join("");
        const expiresAt = new Date(Date.now() + TEAM_CODE_MINUTES * 60_000);
        const data = { codeHash: hashCode(a.tenantId, code), codeExpiresAt: expiresAt };
        await tx.teamWhatsapp.upsert({ where: { membershipId: a.membershipId }, create: { tenantId: a.tenantId, membershipId: a.membershipId, ...data }, update: data });
        const text = `LINK ${code}`;
        return { code, text, expiresAt: expiresAt.toISOString(), number: acct.displayNumber, link: `https://wa.me/${acct.displayNumber.replace(/\D/g, "")}?text=${encodeURIComponent(text)}` };
      },
      { userId: a.userId },
    );
  }

  /** PATCH /me/whatsapp-alerts */
  async prefs(a: TenantAuth, d: { dailySummary?: boolean; newBookings?: boolean; schedule?: boolean; lowStock?: boolean }) {
    await withTenant(
      this.prisma,
      a.tenantId,
      (tx) => tx.teamWhatsapp.upsert({ where: { membershipId: a.membershipId }, create: { tenantId: a.tenantId, membershipId: a.membershipId, ...d }, update: d }),
      { userId: a.userId },
    );
    return this.view(a);
  }

  /** DELETE /me/whatsapp-alerts: the bot forgets the member's phone. */
  async unlink(a: TenantAuth) {
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const row = await tx.teamWhatsapp.findUnique({ where: { membershipId: a.membershipId } });
        if (!row?.linkedAt) return;
        await tx.teamWhatsapp.update({ where: { id: row.id }, data: { phoneE164: null, linkedAt: null, codeHash: null, codeExpiresAt: null } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "team_whatsapp.unlink", entity: "membership", entityId: a.membershipId, ip: a.ip, diff: { via: "app" } });
      },
      { userId: a.userId },
    );
    return this.view(a);
  }

  /* ---------------- what a team member writes ---------------- */

  /** A message to the salon's number: handled here (true) when it is a link code or a linked member's command. */
  async onMessage(tenantId: string, m: WaIncoming): Promise<boolean> {
    if (m.type !== "text" || !m.from) return false;
    const cmd = parseTeamCommand(m.text);
    if (!cmd) return false;
    const key = `team-bot:${m.id}`;
    const from = m.from;
    const ctx = await withTenant(this.prisma, tenantId, async (tx) => {
      // Meta delivered this message before: answered then.
      if (await tx.notificationLog.findFirst({ where: { tenantId, dedupeKey: key }, select: { id: true } })) return null;
      const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true, timezone: true, country: true } });
      const member =
        cmd.kind === "link"
          ? null
          : await tx.teamWhatsapp.findFirst({
              where: { tenantId, phoneE164: from, linkedAt: { not: null }, membership: { status: "active" } },
              select: { id: true, membershipId: true, membership: { select: { userId: true, user: { select: { name: true, locale: true } } } } },
            });
      return { tenant, member };
    });
    if (!ctx) return true;
    const { tenant } = ctx;
    const answer = (body: string) =>
      this.notify.notify(tenantId, { event: TEAM_BOT_EVENT, channel: "whatsapp", recipient: from, dedupeKey: key, body }).then(() => true);

    if (cmd.kind === "link") return answer(await this.claim(tenantId, cmd.code, from, tenant));
    // Not a linked team member: "today" from a client is an ordinary message.
    if (!ctx.member) return false;
    const { member } = ctx;
    const locale = messageLocale(member.membership.user.locale, tenant.locale);
    const r = TEAM_BOT_REPLIES[locale];
    const m0 = await this.members.get(tenantId, member.membership.userId);
    if (!m0 || m0.status !== "active") return false;
    const auth = { userId: member.membership.userId, sessionId: "", tenantId, membershipId: m0.membershipId, role: m0.role, perms: m0.perms, staffId: m0.staffId, modules: m0.modules, ip: "" } as unknown as TenantAuth;
    const tz = await this.zone(tenantId, tenant.timezone);

    if (cmd.kind === "help") return answer(r.help);
    if (cmd.kind === "stop") {
      await withTenant(this.prisma, tenantId, async (tx) => {
        await tx.teamWhatsapp.update({ where: { id: member.id }, data: { phoneE164: null, linkedAt: null, codeHash: null, codeExpiresAt: null } });
        await this.audit.write(tx, { tenantId, userId: auth.userId, action: "team_whatsapp.unlink", entity: "membership", entityId: auth.membershipId, diff: { via: "whatsapp" } });
      });
      this.realtime.toTenant(tenantId, "team_whatsapp.changed", { membershipId: auth.membershipId });
      return answer(r.stopped);
    }
    if (cmd.kind === "today" || cmd.kind === "tomorrow") return answer(await this.dayList(auth, tz, tenant.country, locale, cmd.kind));
    if (!auth.staffId) return answer(r.notStaff);
    if (cmd.kind === "done") return answer(await this.done(auth, tz, tenant.country, locale));
    if (cmd.kind !== "late") return false;
    const minutes = cmd.minutes;
    if (minutes === null || minutes < 1 || minutes > TEAM_LATE_MAX) return answer(r.lateRange);
    return answer(await this.late(auth, tz, tenant.country, locale, minutes));
  }

  /** "LINK <code>": the member whose code it is gets this phone (it leaves anyone else in the salon who had it). */
  private async claim(tenantId: string, code: string, from: string, tenant: { name: string; locale: string }) {
    const out = await withTenant(this.prisma, tenantId, async (tx) => {
      const row = await tx.teamWhatsapp.findFirst({
        where: { tenantId, codeHash: hashCode(tenantId, code), codeExpiresAt: { gt: new Date() }, membership: { status: "active" } },
        select: { id: true, membershipId: true, membership: { select: { userId: true, user: { select: { name: true, locale: true } } } } },
      });
      if (!row) return null;
      // Two phones sending one code at once: the second waits for this lock, then finds the code gone (as Pronto's
      // owner-chat link is a compare-and-set, so two chats racing for one token can't both win).
      const [held] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM team_whatsapp WHERE id = ${row.id}::uuid AND code_hash = ${hashCode(tenantId, code)} FOR UPDATE`;
      if (!held) return null;
      await tx.teamWhatsapp.updateMany({ where: { tenantId, phoneE164: from, NOT: { id: row.id } }, data: { phoneE164: null, linkedAt: null } });
      await tx.teamWhatsapp.update({ where: { id: row.id }, data: { phoneE164: from, linkedAt: new Date(), codeHash: null, codeExpiresAt: null } });
      await this.audit.write(tx, { tenantId, userId: row.membership.userId, action: "team_whatsapp.link", entity: "membership", entityId: row.membershipId, diff: { phone: from } });
      return row;
    });
    if (!out) return TEAM_BOT_REPLIES[messageLocale(tenant.locale)].badCode;
    this.realtime.toTenant(tenantId, "team_whatsapp.changed", { membershipId: out.membershipId });
    const locale = messageLocale(out.membership.user.locale, tenant.locale);
    return renderTemplate(TEAM_BOT_REPLIES[locale].linked, { name: out.membership.user.name?.split(" ")[0] ?? "", salon: tenant.name });
  }

  /** The salon's time zone: its main branch's. */
  private async zone(tenantId: string, fallback: string) {
    const b = await withTenant(this.prisma, tenantId, (tx) =>
      tx.branch.findFirst({ where: { tenantId, deletedAt: null }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { timezone: true } }),
    );
    return b?.timezone ?? fallback;
  }

  /** A local day's appointments: the whole salon for someone who sees every diary, else the member's own. */
  private async items(tx: Tx, auth: TenantAuth, day: string, tz: string, own: boolean) {
    const from = localToInstant(day, 0, tz)!;
    const to = localToInstant(shift(day, 1), 0, tz)!;
    return tx.appointmentItem.findMany({
      where: {
        tenantId: auth.tenantId,
        deletedAt: null,
        startsAt: { gte: new Date(from), lt: new Date(to) },
        ...(own ? { staffId: auth.staffId! } : {}),
        appointment: { deletedAt: null, status: { in: [...OPEN, "completed"] } },
      },
      orderBy: [{ startsAt: "asc" }, { id: "asc" }],
      select: {
        startsAt: true,
        service: { select: { name: true } },
        staff: { select: { name: true } },
        appointment: { select: { client: { select: { firstName: true, lastName: true } } } },
      },
    });
  }

  private async dayList(auth: TenantAuth, tz: string, country: string, locale: MessageLocale, which: "today" | "tomorrow") {
    const r = TEAM_BOT_REPLIES[locale];
    const all = auth.perms.includes("appointments.all");
    if (!all && !auth.staffId) return r.notStaff;
    const day = shift(localDate(Date.now(), tz), which === "today" ? 0 : 1);
    const at = new Date(localToInstant(day, 12 * 60, tz)!);
    const rows = await withTenant(this.prisma, auth.tenantId, (tx) => this.items(tx, auth, day, tz, !all), { userId: auth.userId });
    const vars = { day: which === "today" ? r.today : r.tomorrow, date: visitWhen(at, tz, locale, country).date, count: String(rows.length) };
    if (!rows.length) return renderTemplate(r.none, vars);
    const lines = rows.map((i) => {
      const who = i.appointment.client ? [i.appointment.client.firstName, i.appointment.client.lastName].filter(Boolean).join(" ") : "—";
      return `${visitWhen(i.startsAt, tz, locale, country).time} ${i.service.name} · ${who}${all ? ` (${i.staff.name})` : ""}`;
    });
    return [renderTemplate(r.listHead, vars), ...lines].join("\n");
  }

  /** "done": the stylist's appointment that has begun (in the last 12 hours) and isn't finished, the latest first. */
  private async done(auth: TenantAuth, tz: string, country: string, locale: MessageLocale) {
    const r = TEAM_BOT_REPLIES[locale];
    const now = Date.now();
    const item = await withTenant(
      this.prisma,
      auth.tenantId,
      (tx) =>
        tx.appointmentItem.findFirst({
          where: { tenantId: auth.tenantId, staffId: auth.staffId!, deletedAt: null, appointment: { deletedAt: null, status: { in: [...OPEN] }, startsAt: { lte: new Date(now), gte: new Date(now - 12 * HOUR) } } },
          orderBy: { appointment: { startsAt: "desc" } },
          select: { appointment: { select: { id: true, startsAt: true, client: { select: { firstName: true } } } }, service: { select: { name: true } } },
        }),
      { userId: auth.userId },
    );
    if (!item) return r.nothingDone;
    try {
      await this.appointments.setStatus(auth, item.appointment.id, "complete", { scope: "one" });
    } catch (err) {
      if (err instanceof HttpException) return String((err.getResponse() as { message?: string }).message ?? err.message);
      throw err;
    }
    return renderTemplate(r.done, { time: visitWhen(item.appointment.startsAt, tz, locale, country).time, service: item.service.name, client: item.appointment.client?.firstName ?? "—" });
  }

  /** "late 10": the stylist's next appointment (begun up to 30 minutes ago, or within 3 hours): its client is told, and
   * the owner and managers see it in their bell. */
  private async late(auth: TenantAuth, tz: string, country: string, locale: MessageLocale, minutes: number) {
    const r = TEAM_BOT_REPLIES[locale];
    const now = Date.now();
    const found = await withTenant(
      this.prisma,
      auth.tenantId,
      async (tx) => {
        const item = await tx.appointmentItem.findFirst({
          where: {
            tenantId: auth.tenantId,
            staffId: auth.staffId!,
            deletedAt: null,
            appointment: { deletedAt: null, status: { in: ["pending", "confirmed", "checked_in"] }, startsAt: { gte: new Date(now - 30 * 60_000), lte: new Date(now + 3 * HOUR) } },
          },
          orderBy: { appointment: { startsAt: "asc" } },
          select: { staff: { select: { name: true } }, service: { select: { name: true } }, appointment: { select: { id: true, startsAt: true, client: { select: { firstName: true, lastName: true } } } } },
        });
        if (!item) return null;
        const time = visitWhen(item.appointment.startsAt, tz, locale, country).time;
        const client = item.appointment.client ? [item.appointment.client.firstName, item.appointment.client.lastName].filter(Boolean).join(" ") : "—";
        // The owners' and managers' bell (and their devices), once this commits (Phase 14: through the notifier).
        await this.notifier.notify(tx, {
          tenantId: auth.tenantId,
          userIds: await this.notifier.membersWithRoles(tx, auth.tenantId, ["owner", "manager"]),
          type: "staff_late",
          title: `${item.staff.name} is running ${minutes} min late`,
          body: `${time} ${item.service.name} · ${client}`,
          link: "/calendar",
        });
        await this.audit.write(tx, { tenantId: auth.tenantId, userId: auth.userId, action: "appointment.running_late", entity: "appointment", entityId: item.appointment.id, diff: { minutes, via: "whatsapp" } });
        return { id: item.appointment.id, time, client: item.appointment.client?.firstName ?? "—" };
      },
      { userId: auth.userId },
    );
    if (!found) return r.nothingLate;
    const told = await this.events.booking(auth.tenantId, found.id, "running_late", { minutes });
    return renderTemplate(told ? r.late : r.lateTeam, { client: found.client, minutes: String(minutes), time: found.time });
  }

  /* ---------------- what the bot starts ---------------- */

  /** Every 15 minutes: each salon's morning summary and tomorrow's schedules, when it is time for them where it is. */
  async tick(now = Date.now()): Promise<{ queued: number }> {
    const tenants = await this.prisma.$queryRaw<{ tenant_id: string; timezone: string }[]>`SELECT tenant_id, timezone FROM app_team_whatsapp_tenants()`;
    let queued = 0;
    for (const t of tenants) {
      try {
        const ids = await withTenant(this.prisma, t.tenant_id, async (tx) => {
          const tz = (await tx.branch.findFirst({ where: { tenantId: t.tenant_id, deletedAt: null }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { timezone: true } }))?.timezone ?? t.timezone;
          const at = minutesNow(now, tz);
          const out: string[] = [];
          if (at >= SUMMARY[0] && at < SUMMARY[1]) out.push(...(await this.summaries(tx, t.tenant_id, tz, now)));
          if (at >= SCHEDULE[0] && at < SCHEDULE[1]) out.push(...(await this.schedules(tx, t.tenant_id, tz, now)));
          return out;
        });
        for (const id of ids) await this.notify.kick(t.tenant_id, id);
        queued += ids.length;
      } catch (err) {
        this.log.warn(`team bot for ${t.tenant_id} not run: ${String(err)}`);
      }
    }
    return { queued };
  }

  /** Linked members who want this, with their language. */
  private async linked(tx: Tx, tenantId: string, where: { dailySummary?: true; schedule?: true }, roles?: ("owner" | "manager")[]) {
    return tx.teamWhatsapp.findMany({
      where: { tenantId, linkedAt: { not: null }, ...where, membership: { status: "active", ...(roles ? { role: { in: roles } } : {}) } },
      select: { phoneE164: true, membershipId: true, membership: { select: { staffId: true, user: { select: { locale: true } } } } },
    });
  }

  /** The owner's and managers' morning summary: today's bookings, and how yesterday went. */
  private async summaries(tx: Tx, tenantId: string, tz: string, now: number): Promise<string[]> {
    const to = await this.linked(tx, tenantId, { dailySummary: true }, ["owner", "manager"]);
    if (!to.length) return [];
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true, country: true, currency: true } });
    const today = localDate(now, tz);
    const [d0, d1, y0] = [localToInstant(today, 0, tz)!, localToInstant(shift(today, 1), 0, tz)!, localToInstant(shift(today, -1), 0, tz)!].map((x) => new Date(x));
    const day = await tx.appointment.findMany({ where: { tenantId, deletedAt: null, startsAt: { gte: d0, lt: d1 }, status: { in: [...OPEN] } }, orderBy: { startsAt: "asc" }, select: { startsAt: true } });
    const done = await tx.appointment.count({ where: { tenantId, deletedAt: null, startsAt: { gte: y0, lt: d0 }, status: "completed" } });
    const noShows = await tx.appointment.count({ where: { tenantId, deletedAt: null, startsAt: { gte: y0, lt: d0 }, status: "no_show" } });
    const [sales] = await tx.$queryRaw<{ total: string | null }[]>`
      SELECT sum(total)::text AS total FROM sales WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NULL AND status IN ('paid', 'partially_paid')
         AND coalesce(closed_at, created_at) >= ${y0} AND coalesce(closed_at, created_at) < ${d0}`;
    const ids: string[] = [];
    for (const m of to) {
      const locale = messageLocale(m.membership.user.locale, t.locale);
      const wa = await this.waTemplates.approved(tx, tenantId, "daily_summary", locale);
      if (!wa) continue;
      const vars = {
        salon: t.name,
        date: visitWhen(new Date(localToInstant(today, 12 * 60, tz)!), tz, locale, t.country).date,
        count: String(day.length),
        first: day[0] ? visitWhen(day[0].startsAt, tz, locale, t.country).time : "-",
        done: String(done),
        no_shows: String(noShows),
        sales: new Intl.NumberFormat(`${locale}-${t.country}`, { style: "currency", currency: t.currency }).format(Number(sales?.total ?? 0)),
      };
      const id = await this.notify.add(tx, tenantId, {
        event: "daily_summary",
        channel: "whatsapp",
        recipient: m.phoneE164!,
        dedupeKey: `daily_summary:${today}:${m.membershipId}`,
        body: renderTemplate(wa.text, vars),
        payload: { template: wa.name, language: wa.language, params: waParams(wa.params, vars), buttons: [] },
      });
      if (id) ids.push(id);
    }
    return ids;
  }

  /** Each linked stylist's appointments tomorrow (none: no message). */
  private async schedules(tx: Tx, tenantId: string, tz: string, now: number): Promise<string[]> {
    const to = (await this.linked(tx, tenantId, { schedule: true })).filter((m) => m.membership.staffId);
    if (!to.length) return [];
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true, country: true } });
    const tomorrow = shift(localDate(now, tz), 1);
    const ids: string[] = [];
    for (const m of to) {
      const staffId = m.membership.staffId!;
      const staff = await tx.staff.findFirst({ where: { tenantId, id: staffId, deletedAt: null }, select: { name: true } });
      if (!staff) continue;
      const rows = await this.items(tx, { tenantId, staffId } as TenantAuth, tomorrow, tz, true);
      const open = rows;
      if (!open.length) continue;
      const locale = messageLocale(m.membership.user.locale, t.locale);
      const wa = await this.waTemplates.approved(tx, tenantId, "staff_schedule", locale);
      if (!wa) continue;
      const vars = {
        staff: staff.name.split(" ")[0]!,
        salon: t.name,
        date: visitWhen(new Date(localToInstant(tomorrow, 12 * 60, tz)!), tz, locale, t.country).date,
        count: String(open.length),
        list: scheduleLine(open.map((i) => `${visitWhen(i.startsAt, tz, locale, t.country).time} ${i.service.name} (${i.appointment.client?.firstName ?? "—"})`)),
      };
      const id = await this.notify.add(tx, tenantId, {
        event: "staff_schedule",
        channel: "whatsapp",
        recipient: m.phoneE164!,
        dedupeKey: `staff_schedule:${tomorrow}:${m.membershipId}`,
        body: renderTemplate(wa.text, vars),
        payload: { template: wa.name, language: wa.language, params: waParams(wa.params, vars), buttons: [] },
      });
      if (id) ids.push(id);
    }
    return ids;
  }
}
