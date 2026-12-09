// Phase 18F: Settings → Messaging rules (rules.service.ts). The owner's main switch for automated client messages, the
// SMS hours and limits, and the channels by day of the week:
// - switch off: every automated kind is held and logged as not sent with the reason; the exempt kinds (a receipt, a
//   link asked for, replies, a payment link, the channel test) and the team's own messages still go;
// - a text outside the hours waits for the next start and then goes exactly once (parallel tries, a restart); the
//   1-hour reminder, running late and a waitlist offer go now; a change to a visit that starts before the hours open
//   goes now, a 24-hour reminder for it doesn't;
// - the limits are counted atomically (parallel sends can't pass them) and given back when the provider refuses;
// - the day's channels: the order picks, the client's Telegram/Viber and their opt-outs win, an unconnected channel is
//   skipped;
// - settings are per salon, validated, owners and managers only, audited.
import { randomUUID } from "node:crypto";
import { withTenant } from "@salon/db";
import { MESSAGING_RULES_DEFAULTS, type MessagingRules, RULES_EXEMPT_EVENTS } from "@salon/shared";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, joinAs, openHarness } from "./support";
import { EventsService } from "../src/modules/messaging/events.service";
import { type Notice, NotifyService } from "../src/modules/messaging/notify.service";
import { MessagingRulesService } from "../src/modules/messaging/rules.service";

let h: Harness;
let notify: NotifyService;
let rules: MessagingRulesService;
let events: EventsService;
beforeAll(async () => {
  h = await openHarness();
  notify = h.app.get(NotifyService);
  rules = h.app.get(MessagingRulesService);
  events = h.app.get(EventsService);
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+1416${String(Date.now() % 100_000).padStart(5, "0")}${String(++n % 100).padStart(2, "0")}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const week = <T>(v: T) => Array.from({ length: 7 }, () => v);
const hh = (x: number) => `${String(((x % 24) + 24) % 24).padStart(2, "0")}:00`;

async function put(s: Salon, patch: Partial<MessagingRules>, token = s.token) {
  return call(h, "PUT", "/messaging/rules", { token, body: { ...MESSAGING_RULES_DEFAULTS, ...patch } });
}
async function setRules(s: Salon, patch: Partial<MessagingRules>) {
  const r = await put(s, patch);
  if (r.status !== 200) throw new Error(`rules: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as MessagingRules;
}
/** Logged, not sent yet (the test sends it with `attempt`, so nothing races it). */
const add = (tenantId: string, n: Partial<Notice> & Pick<Notice, "channel" | "recipient">) =>
  withTenant(h.prisma, tenantId, (tx) => notify.add(tx, tenantId, { event: "booking_confirmed", dedupeKey: `t:${randomUUID()}`, body: "Hello from the salon", ...n }));
const row = async (id: string) => (await q("SELECT status, error, attempts, next_attempt_at FROM notification_log WHERE id = $1", [id]))[0] as { status: string; error: string | null; attempts: number; next_attempt_at: Date | null };
const textsTo = async (to: string) => ((await call(h, "GET", `/dev/sms?to=${encodeURIComponent(to)}`)).body.data as unknown[]).length;
async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
async function utcSalon() {
  const s = await salonIn(h);
  await q("UPDATE tenants SET timezone = 'UTC' WHERE id = $1", [s.tenantId]);
  await q("UPDATE branches SET timezone = 'UTC' WHERE tenant_id = $1", [s.tenantId]);
  return s;
}
const gate = (s: Salon, m: { event: string; channel?: "sms" | "email" | "whatsapp"; appointmentId?: string | null; clientId?: string | null; recipient?: string; toClient?: boolean }, now?: number) =>
  withTenant(h.prisma, s.tenantId, (tx) =>
    rules.gate(tx, s.tenantId, { channel: "sms", clientId: null, appointmentId: null, recipient: "+14165550100", toClient: true, ...m }, now),
  );

describe("settings", () => {
  it("defaults hold nothing; owners and managers change them, audited; others only read; invalid ones are refused", async () => {
    const s = await salonIn(h);
    const g = await call(h, "GET", "/messaging/rules", { token: s.token });
    expect(g.status).toBe(200);
    expect(g.body).toMatchObject({ ...MESSAGING_RULES_DEFAULTS, smsSender: null });

    const staff = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", "/messaging/rules", { token: staff.token })).status).toBe(200);
    expect((await put(s, { automatedOn: false }, staff.token)).status).toBe(403);
    const manager = await joinAs(h, s.token, "manager");
    expect((await put(s, { automatedOn: false }, manager.token)).status).toBe(200);
    expect((await call(h, "GET", "/messaging/rules", { token: staff.token })).body.automatedOn).toBe(false);
    const audit = await q("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'messaging_rules.update'", [s.tenantId]);
    expect(audit).toHaveLength(1);
    expect(audit[0].diff).toMatchObject({ before: { automatedOn: true }, after: { automatedOn: false } });

    const bad = async (patch: Partial<MessagingRules>) => {
      const r = await put(s, patch);
      expect(r.status).toBe(400);
      return r.body.error.fields as Record<string, string[]>;
    };
    expect(await bad({ smsHours: { enabled: true, days: week([{ from: "09:00", to: "12:00" }, { from: "11:00", to: "13:00" }]) } })).toHaveProperty(["smsHours.days.0.1.from"]);
    expect(await bad({ smsHours: { enabled: true, days: week([{ from: "09:00", to: "09:00" }]) } })).toHaveProperty(["smsHours.days.0.0.to"]);
    expect(await bad({ smsHours: { enabled: true, days: week([]) } })).toHaveProperty(["smsHours.days"]);
    expect(await bad({ smsCaps: { perDay: -1, perClientDay: null, perClientWeek: null } })).toHaveProperty(["smsCaps.perDay"]);
    expect(await bad({ smsHours: { enabled: true, days: week([{ from: "9am", to: "17:00" }]) } })).toHaveProperty(["smsHours.days.0.0.from"]);
    // Unchanged by the refused ones.
    expect((await call(h, "GET", "/messaging/rules", { token: s.token })).body.automatedOn).toBe(false);
  });

  it("the salon's one text sender is shown", async () => {
    const s = await salonIn(h);
    await call(h, "PUT", "/channels/sms", { token: s.token, body: { channel: "sms", provider: "twilio", accountSid: `AC${"b".repeat(32)}`, authToken: "0123456789abcdef0123456789abcdef", from: "+16475550123" } });
    expect((await call(h, "GET", "/messaging/rules", { token: s.token })).body.smsSender).toEqual({ provider: "twilio", hint: "+16475550123" });
  });

  it("each salon has its own rules and its own limits", async () => {
    const a = await salonIn(h);
    const b = await salonIn(h);
    await setRules(a, { automatedOn: false, smsCaps: { perDay: 0, perClientDay: null, perClientWeek: null } });
    expect((await call(h, "GET", "/messaging/rules", { token: b.token })).body).toMatchObject({ automatedOn: true, smsCaps: { perDay: null } });
    expect(await gate(a, { event: "reminder_24h" })).toMatchObject({ act: "skip" });
    expect(await gate(b, { event: "reminder_24h" })).toMatchObject({ act: "send" });
    await setRules(a, { smsCaps: { perDay: 1, perClientDay: null, perClientWeek: null } });
    await setRules(b, { smsCaps: { perDay: 1, perClientDay: null, perClientWeek: null } });
    expect(await gate(a, { event: "reminder_24h" })).toMatchObject({ act: "send" });
    // A's limit used up doesn't touch B's.
    expect(await gate(b, { event: "reminder_24h" })).toMatchObject({ act: "send" });
    expect(await gate(a, { event: "reminder_24h" })).toMatchObject({ act: "skip" });
  });
});

describe("the main switch", () => {
  const AUTOMATED = ["booking_confirmed", "booking_rescheduled", "booking_cancelled", "reminder_24h", "reminder_1h", "running_late", "waitlist_offer", "review_request", "thank_you", "reactivation", "birthday", "rebook_due", "package_expiring", "membership_ending", "missed_call", "call_voicemail", "call_follow_up", "campaign"];

  it("off: every automated kind is held on every channel, and logged as not sent with the reason", async () => {
    const s = await salonIn(h);
    await setRules(s, { automatedOn: false });
    for (const event of AUTOMATED)
      for (const channel of ["sms", "email", "whatsapp"] as const) expect([event, channel, await gate(s, { event, channel })]).toEqual([event, channel, { act: "skip", reason: "Not sent: automated messages are turned off (Settings → Messaging rules)" }]);
    // Through the log: a reminder by email and by text.
    const ids = [await add(s.tenantId, { event: "reminder_24h", channel: "email", recipient: "maya@example.test" }), await add(s.tenantId, { event: "reminder_24h", channel: "sms", recipient: phone() })];
    for (const id of ids) expect(await notify.attempt(s.tenantId, id!)).toEqual({ status: "failed", error: "Not sent: automated messages are turned off (Settings → Messaging rules)", providerId: null });
    // A real booking: its confirmations are logged, and held.
    const c = await client(s, { email: "maya@example.test", phone: phone() });
    const r = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(nextWeekday(2), "10:00"), clientId: c } });
    expect(r.status).toBe(201);
    let log: { channel: string; status: string; error: string | null }[] = [];
    for (let i = 0; i < 100; i++) {
      log = await q("SELECT channel, status, error FROM notification_log WHERE tenant_id = $1 AND appointment_id = $2 ORDER BY channel", [s.tenantId, r.body.id]);
      if (log.length && log.every((l) => l.status !== "queued")) break;
      await sleep(50);
    }
    expect(log).toEqual([
      { channel: "email", status: "failed", error: expect.stringMatching(/automated messages are turned off/) },
      { channel: "sms", status: "failed", error: expect.stringMatching(/automated messages are turned off/) },
    ]);
  });

  it("off: what the client asked for, the replies and the team's own messages still go", async () => {
    const s = await salonIn(h);
    await setRules(s, { automatedOn: false, smsHours: { enabled: true, days: week([{ from: "00:00", to: "00:01" }]) }, smsCaps: { perDay: 0, perClientDay: 0, perClientWeek: 0 } });
    const c = await client(s, { email: "maya@example.test" });
    // Exempt from the switch, the hours and the limits alike.
    for (const event of RULES_EXEMPT_EVENTS) expect([event, await gate(s, { event, clientId: c })]).toEqual([event, { act: "send", release: expect.any(Function) }]);
    for (const event of ["new_booking", "low_stock", "daily_summary", "staff_schedule", "team_bot"]) expect([event, await gate(s, { event, toClient: false })]).toEqual([event, { act: "send", release: expect.any(Function) }]);
    const id = await add(s.tenantId, { event: "call_link", channel: "sms", recipient: phone(), clientId: c });
    expect((await notify.attempt(s.tenantId, id!))?.status).toBe("sent");
    const team = await add(s.tenantId, { event: "new_booking", channel: "email", recipient: "owner@example.test" });
    expect((await notify.attempt(s.tenantId, team!))?.status).toBe("sent");
  });
});

describe("SMS hours", () => {
  it("outside the hours a text waits for the next start, then goes exactly once (parallel tries, a restart)", async () => {
    const s = await utcSalon();
    const now = new Date();
    // Every day 2–3 hours from now (UTC): now is outside.
    await setRules(s, { smsHours: { enabled: true, days: week([{ from: hh(now.getUTCHours() + 2), to: hh(now.getUTCHours() + 3) }]) } });
    const to = phone();
    const id = (await add(s.tenantId, { event: "reminder_24h", channel: "sms", recipient: to }))!;
    expect(await notify.attempt(s.tenantId, id)).toEqual({ status: "queued", error: "Waiting for the SMS hours (Settings → Messaging rules)", providerId: null });
    const r = await row(id);
    // Not a try; due at the next start.
    expect(r.attempts).toBe(0);
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours() + 2);
    expect(r.next_attempt_at!.getTime()).toBe(next);
    // Tried again early (a stray job): waits again, still not a try.
    expect((await notify.attempt(s.tenantId, id))?.status).toBe("queued");
    expect((await row(id)).attempts).toBe(0);
    expect(await textsTo(to)).toBe(0);

    // The hours come (here: the owner widens them); four tries at once and a restart's resume: one text.
    await setRules(s, { smsHours: { enabled: true, days: week([{ from: "00:00", to: "24:00" }]) } });
    const outs = await Promise.all([notify.attempt(s.tenantId, id), notify.attempt(s.tenantId, id), notify.attempt(s.tenantId, id), (notify as unknown as { resume(): Promise<void> }).resume().then(() => null), notify.attempt(s.tenantId, id)]);
    expect(outs.filter((o) => o?.status === "sent").length).toBeLessThanOrEqual(1);
    for (let i = 0; i < 100 && (await row(id)).status !== "sent"; i++) await sleep(50);
    await sleep(300);
    expect(await row(id)).toMatchObject({ status: "sent", attempts: 1, error: null, next_attempt_at: null });
    expect(await textsTo(to)).toBe(1);
    expect(await notify.attempt(s.tenantId, id)).toBeNull();
  });

  it("hours only hold texts: email and WhatsApp go any time", async () => {
    const s = await utcSalon();
    const now = new Date();
    await setRules(s, { smsHours: { enabled: true, days: week([{ from: hh(now.getUTCHours() + 2), to: hh(now.getUTCHours() + 3) }]) } });
    expect(await gate(s, { event: "reminder_24h", channel: "email" })).toMatchObject({ act: "send" });
    expect(await gate(s, { event: "reminder_24h", channel: "whatsapp" })).toMatchObject({ act: "send" });
    expect(await gate(s, { event: "reminder_24h", channel: "sms" })).toMatchObject({ act: "defer" });
  });

  it("time-critical texts: the 1-hour reminder, running late and a waitlist offer go now; a visit before the hours open: a change goes, the 24-hour reminder doesn't", async () => {
    const s = await salonIn(h);
    await q("UPDATE tenants SET timezone = 'Asia/Kolkata' WHERE id = $1", [s.tenantId]);
    await q("UPDATE branches SET timezone = 'Asia/Kolkata' WHERE tenant_id = $1", [s.tenantId]);
    const TUESDAY = nextWeekday(2);
    const MONDAY = new Date(Date.parse(`${TUESDAY}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const c = await client(s, { phone: phone() });
    const r = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "10:00"), clientId: c } });
    expect(r.status).toBe(201);
    const appointmentId = r.body.id as string;
    const late = Date.parse(at(MONDAY, "21:00"));

    // Hours 12:00–20:00: Monday 21:00 → next start Tuesday 12:00, after the 10:00 visit.
    await setRules(s, { smsHours: { enabled: true, days: week([{ from: "12:00", to: "20:00" }]) } });
    for (const event of ["reminder_1h", "running_late", "waitlist_offer"]) expect([event, await gate(s, { event, appointmentId }, late)]).toEqual([event, expect.objectContaining({ act: "send" })]);
    for (const event of ["booking_confirmed", "booking_rescheduled", "booking_cancelled"]) expect([event, await gate(s, { event, appointmentId }, late)]).toEqual([event, expect.objectContaining({ act: "send" })]);
    expect(await gate(s, { event: "reminder_24h", appointmentId }, late)).toEqual({ act: "skip", reason: "Not sent: outside the SMS hours, and the visit is before they start again" });

    // Hours 08:00–20:00: the next start (Tuesday 08:00) is before the visit, so they wait.
    await setRules(s, { smsHours: { enabled: true, days: week([{ from: "08:00", to: "20:00" }]) } });
    for (const event of ["reminder_24h", "booking_confirmed"]) expect([event, await gate(s, { event, appointmentId }, late)]).toEqual([event, { act: "defer", until: new Date(at(TUESDAY, "08:00")), reason: expect.any(String) }]);
    // A message about no visit (a missed call, a campaign) just waits.
    expect(await gate(s, { event: "missed_call" }, late)).toEqual({ act: "defer", until: new Date(at(TUESDAY, "08:00")), reason: expect.any(String) });
  });

  it("counted in the salon's zone on daylight-saving days, and across midnight (Toronto, 1 November 2026)", async () => {
    const s = await salonIn(h);
    await q("UPDATE tenants SET timezone = 'America/Toronto' WHERE id = $1", [s.tenantId]);
    await setRules(s, { smsHours: { enabled: true, days: week([{ from: "09:00", to: "20:00" }]) } });
    // 01:30 EST (the second one): the next 09:00 is EST, 14:00Z.
    expect(await gate(s, { event: "reactivation" }, Date.parse("2026-11-01T06:30:00Z"))).toEqual({ act: "defer", until: new Date("2026-11-01T14:00:00Z"), reason: expect.any(String) });
    // 8 March 2026, 01:30 EST: the next 09:00 is EDT, 13:00Z.
    expect(await gate(s, { event: "reactivation" }, Date.parse("2026-03-08T06:30:00Z"))).toEqual({ act: "defer", until: new Date("2026-03-08T13:00:00Z"), reason: expect.any(String) });
    // Midnight-spanning hours: Saturday 22:00–02:00 covers Sunday 01:00 there.
    await setRules(s, { smsHours: { enabled: true, days: [[], [], [], [], [], [], [{ from: "22:00", to: "02:00" }]] } });
    expect(await gate(s, { event: "reactivation" }, Date.parse("2026-12-13T06:00:00Z"))).toMatchObject({ act: "send" }); // Sunday 01:00 EST
    expect(await gate(s, { event: "reactivation" }, Date.parse("2026-12-13T07:00:00Z"))).toEqual({ act: "defer", until: new Date("2026-12-20T03:00:00Z"), reason: expect.any(String) });
  });
});

describe("SMS limits", () => {
  it("a salon's daily limit holds under parallel sends", async () => {
    const s = await utcSalon();
    await setRules(s, { smsCaps: { perDay: 3, perClientDay: null, perClientWeek: null } });
    const ids = await Promise.all(Array.from({ length: 10 }, () => add(s.tenantId, { event: "reminder_24h", channel: "sms", recipient: phone() })));
    const outs = await Promise.all(ids.map((id) => notify.attempt(s.tenantId, id!)));
    expect(outs.filter((o) => o?.status === "sent")).toHaveLength(3);
    const refused = outs.filter((o) => o?.status === "failed");
    expect(refused).toHaveLength(7);
    expect(refused[0]!.error).toBe("Not sent: the salon's 3 automated texts for today are used up (Settings → Messaging rules)");
    // Exempt messages aren't counted or held.
    expect((await notify.attempt(s.tenantId, (await add(s.tenantId, { event: "call_link", channel: "sms", recipient: phone() }))!))?.status).toBe("sent");
  });

  it("a client's daily and weekly limits hold under parallel sends, and the week starts on Monday", async () => {
    const s = await utcSalon();
    await setRules(s, { smsCaps: { perDay: null, perClientDay: 2, perClientWeek: 3 } });
    const c = await client(s, { phone: phone() });
    const ids = await Promise.all(Array.from({ length: 6 }, () => add(s.tenantId, { event: "reminder_24h", channel: "sms", recipient: "+14165550199", clientId: c })));
    const outs = await Promise.all(ids.map((id) => notify.attempt(s.tenantId, id!)));
    expect(outs.filter((o) => o?.status === "sent")).toHaveLength(2);
    expect(outs.find((o) => o?.status === "failed")!.error).toBe("Not sent: this client has had 2 automated texts today (Settings → Messaging rules)");

    // The week, by the day passed in: Monday 14, Tuesday 15 Dec 2026 (a week of its own, far from today's).
    const s2 = await utcSalon();
    await setRules(s2, { smsCaps: { perDay: null, perClientDay: 2, perClientWeek: 3 } });
    const mon = Date.parse("2027-12-13T10:00:00Z");
    const day = 86_400_000;
    const g = (t: number) => gate(s2, { event: "reminder_24h", clientId: c }, t);
    expect((await g(mon)).act).toBe("send");
    expect((await g(mon)).act).toBe("send");
    expect(await g(mon)).toEqual({ act: "skip", reason: "Not sent: this client has had 2 automated texts today (Settings → Messaging rules)" });
    expect((await g(mon + day)).act).toBe("send");
    expect(await g(mon + 2 * day)).toEqual({ act: "skip", reason: "Not sent: this client has had 3 automated texts this week (Settings → Messaging rules)" });
    // Sunday is still that week; the next Monday is a new one.
    expect((await g(mon + 6 * day)).act).toBe("skip");
    expect((await g(mon + 7 * day)).act).toBe("send");
    // Another client isn't counted with this one.
    expect((await gate(s2, { event: "reminder_24h", clientId: null, recipient: "+14165550123" }, mon + 2 * day)).act).toBe("send");
  });

  it("a text the provider refuses gives its count back", async () => {
    const s = await utcSalon();
    // Keys Twilio refuses (the fake answers 401 for this token): fails at once.
    await call(h, "PUT", "/channels/sms", { token: s.token, body: { channel: "sms", provider: "twilio", accountSid: `AC${"c".repeat(32)}`, authToken: "0".repeat(32), from: "+16475550123" } });
    await setRules(s, { smsCaps: { perDay: 1, perClientDay: null, perClientWeek: null } });
    const id = (await add(s.tenantId, { event: "reminder_24h", channel: "sms", recipient: phone() }))!;
    const o = await notify.attempt(s.tenantId, id);
    expect(o?.status).toBe("failed");
    expect(o?.error).not.toMatch(/Messaging rules/);
    const today = new Date().toISOString().slice(0, 10);
    expect(Number((await h.redis.get(`msgcap:${s.tenantId}:d:${today}`)) ?? 0)).toBe(0);
  });
});

describe("channels by day", () => {
  const today = () => new Date().getUTCDay();
  const schedule = (d: { email: boolean; chat: ("whatsapp" | "sms")[] }, others = { email: true, chat: ["sms" as const] }) => ({
    daySchedule: { enabled: true, days: Array.from({ length: 7 }, (_, i) => (i === today() ? d : others)) },
  });
  const route = (s: Salon, to: { channel: string; recipient: string }[], o: { phone: string | null; whatsapp: boolean }, now?: number) =>
    withTenant(h.prisma, s.tenantId, (tx) => rules.byDay(tx, s.tenantId, to as { channel: "sms"; recipient: string }[], { ...o, now }));
  const P = "+14165550142";
  const E = { channel: "email", recipient: "maya@example.test" };

  it("the day's order picks the first channel the client can be reached on; email only if the day has it", async () => {
    const s = await utcSalon();
    await setRules(s, schedule({ email: false, chat: ["whatsapp", "sms"] }));
    // WhatsApp available (opted in, template approved: the salon's number is connected).
    expect(await route(s, [E, { channel: "whatsapp", recipient: P }], { phone: P, whatsapp: true })).toEqual([{ channel: "whatsapp", recipient: P }]);
    // Not connected / no template: skipped, the next in the order.
    expect(await route(s, [E, { channel: "sms", recipient: P }], { phone: P, whatsapp: false })).toEqual([{ channel: "sms", recipient: P }]);
    await setRules(s, schedule({ email: true, chat: ["sms"] }));
    // A WhatsApp client on an SMS-only day gets a text.
    expect(await route(s, [E, { channel: "whatsapp", recipient: P }], { phone: P, whatsapp: true })).toEqual([E, { channel: "sms", recipient: P }]);
    await setRules(s, schedule({ email: false, chat: [] }));
    expect(await route(s, [E, { channel: "sms", recipient: P }], { phone: P, whatsapp: true })).toEqual([]);
    // Another day of the week is that day's.
    expect(await route(s, [E, { channel: "sms", recipient: P }], { phone: P, whatsapp: true }, Date.now() + 86_400_000)).toEqual([E, { channel: "sms", recipient: P }]);
    // Schedule off: as the caller made it.
    await setRules(s, { daySchedule: { ...MESSAGING_RULES_DEFAULTS.daySchedule, enabled: false } });
    expect(await route(s, [E, { channel: "whatsapp", recipient: P }], { phone: P, whatsapp: true })).toEqual([E, { channel: "whatsapp", recipient: P }]);
  });

  it("precedence: the client's opt-outs and their own Telegram or Viber win over the day's order", async () => {
    const s = await utcSalon();
    await setRules(s, schedule({ email: true, chat: ["whatsapp"] }));
    // Opted out of WhatsApp (whatsapp: false): not sent there, and not moved to a text the day doesn't list.
    expect(await route(s, [E, { channel: "sms", recipient: P }], { phone: P, whatsapp: false })).toEqual([E]);
    // A client on the salon's Telegram stays there on a day with chat.
    expect(await route(s, [E, { channel: "telegram", recipient: "777" }], { phone: P, whatsapp: true })).toEqual([E, { channel: "telegram", recipient: "777" }]);
    // No chat that day: nothing on Telegram either.
    await setRules(s, schedule({ email: true, chat: [] }));
    expect(await route(s, [E, { channel: "viber", recipient: "v1" }], { phone: P, whatsapp: true })).toEqual([E]);
  });

  it("a real booking follows today's channels (WhatsApp not connected: skipped for a text)", async () => {
    const s = await salonIn(h);
    const tz = (await q("SELECT timezone FROM branches WHERE tenant_id = $1 LIMIT 1", [s.tenantId]))[0].timezone as string;
    const weekday = new Date(new Date().toLocaleString("en-US", { timeZone: tz })).getDay();
    const days = Array.from({ length: 7 }, (_, i) => (i === weekday ? { email: false, chat: ["whatsapp" as const, "sms" as const] } : { email: true, chat: [] }));
    await setRules(s, { daySchedule: { enabled: true, days } });
    const c = await client(s, { email: "maya@example.test", phone: phone(), optInWhatsapp: true });
    const r = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(nextWeekday(2), "10:00"), clientId: c } });
    expect(r.status).toBe(201);
    const log = await q("SELECT channel FROM notification_log WHERE tenant_id = $1 AND appointment_id = $2", [s.tenantId, r.body.id]);
    expect(log.map((l) => l.channel)).toEqual(["sms"]);
    // The 24-hour reminder composed now, as well.
    expect(await events.booking(s.tenantId, r.body.id, "reminder_24h")).toBe(1);
  });
});
