// Phase 11: the team's WhatsApp bot (PLAN.md §2I "Owner/staff bot"; review log #69). A team member links their phone
// with a one-time code sent to the salon's number (hashed, 15 minutes, once); then "today", "tomorrow", "done",
// "late 10", "help" and "stop" from that phone are answered with their own permissions. The bot itself sends only
// approved templates: the owner's morning summary, each stylist's schedule for tomorrow, and new online bookings.
// CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { at, bookIn, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, freshIp, type Harness, joinAs, openHarness, uniqueEmail } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const TUESDAY = nextWeekday(2);
const MONDAY = new Date(Date.parse(`${TUESDAY}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const book = bookIn(() => h);
let n = 0;
const phone = () => `+9193${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
type Sent = { method: string; body: Record<string, unknown> };
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Alerts = { available: boolean; number: string | null; linked: { phone: string; at: string } | null; dailySummary: boolean; newBookings: boolean; schedule: boolean; canSummary: boolean; canSchedule: boolean };

/** A salon with WhatsApp connected, and these templates approved by Meta (English). */
async function waSalon(approve: string[] = []): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  for (const event of approve) {
    expect((await call(h, "POST", `/whatsapp/templates/${event}/submit?locale=en`, { token: s.token })).status).toBe(200);
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: su.wabaId, name: `${event}_v1`, language: "en", event: "APPROVED" } })).status).toBe(200);
  }
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
const alerts = async (token: string) => (await call(h, "GET", "/me/whatsapp-alerts", { token })).body as Alerts;
const code = async (token: string) => {
  const r = await call(h, "POST", "/me/whatsapp-alerts/code", { token });
  expect(r.status).toBe(200);
  return r.body as { code: string; text: string; link: string; expiresAt: string; number: string };
};
const sent = async (s: WaSalon) => ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data.filter((c) => c.method === "messages");
const say = (s: WaSalon, from: string, text: string) => {
  const payload = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: s.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, contacts: [{ profile: { name: "Me" }, wa_id: from.slice(1) }], messages: [{ from: from.slice(1), id: `wamid.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }] } }] }],
  });
  return h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
};
async function until<T>(read: () => Promise<T>, ok: (x: T) => boolean): Promise<T> {
  let x = await read();
  for (let i = 0; i < 100 && !ok(x); i++) {
    await new Promise((r) => setTimeout(r, 50));
    x = await read();
  }
  return x;
}
/** The salon's free-text answers to `mobile`, oldest first: waits for the `count`th. */
async function answers(s: WaSalon, mobile: string, count: number) {
  const read = async () => (await sent(s)).filter((c) => c.body.type === "text" && c.body.to === mobile.slice(1)).map((c) => (c.body.text as { body: string }).body).reverse();
  return until(read, (x) => x.length >= count);
}
/** Writes `text` from `mobile` and returns the bot's answer to it. */
async function ask(s: WaSalon, mobile: string, text: string) {
  const before = (await answers(s, mobile, 0)).length;
  expect((await say(s, mobile, text)).statusCode).toBe(200);
  const all = await answers(s, mobile, before + 1);
  expect(all.length).toBe(before + 1);
  return all[before]!;
}
async function link(s: WaSalon, token: string, mobile: string) {
  const c = await code(token);
  expect(await ask(s, mobile, c.text)).toMatch(/^Connected, /);
}
async function stylist(s: Salon, staffId: string) {
  const m = await joinAs(h, s.token, "staff");
  const [row] = await q("SELECT m.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1 AND m.tenant_id = $2", [m.email, s.tenantId]);
  expect((await call(h, "PATCH", `/staff/${staffId}`, { token: s.token, body: { memberId: row.id } })).status).toBe(200);
  return m;
}
async function client(s: Salon, firstName: string, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName, lastName: "Patel", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
/** Moves an appointment (and its one item) to start `ms` from now. */
async function place(id: string, ms: number) {
  const from = new Date(Date.now() + ms);
  const to = new Date(from.getTime() + 30 * 60_000);
  await q("UPDATE appointments SET starts_at = $2, ends_at = $3 WHERE id = $1", [id, from, to]);
  await q("UPDATE appointment_items SET starts_at = $2, ends_at = $3 WHERE appointment_id = $1", [id, from, to]);
}
const istDay = (ms: number) => new Date(ms + 5.5 * 3_600_000).toISOString().slice(0, 10);

describe("the team's WhatsApp bot", () => {
  it("links a phone with a one-time code: wrong, run-out and used codes don't; the phone moves to whoever links it last; stop forgets it", async () => {
    const s = await waSalon();
    const before = await alerts(s.token);
    expect(before).toMatchObject({ available: true, linked: null, dailySummary: true, newBookings: true, schedule: true, canSummary: true, canSchedule: false });

    const c = await code(s.token);
    expect(c.code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/);
    expect(c.text).toBe(`LINK ${c.code}`);
    expect(c.link).toBe(`https://wa.me/${c.number.replace(/\D/g, "")}?text=LINK%20${c.code}`);
    expect(Date.parse(c.expiresAt) - Date.now()).toBeGreaterThan(14 * 60_000);
    // Only its hash is kept.
    const [row] = await q("SELECT code_hash FROM team_whatsapp WHERE tenant_id = $1", [s.tenantId]);
    expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.code_hash).not.toContain(c.code);

    const mobile = phone();
    expect(await ask(s, mobile, "LINK 22222222")).toMatch(/^This code isn't valid or has run out\./);
    expect(await ask(s, mobile, `link ${c.code.toLowerCase()}`)).toMatch(/^Connected, .*! This is .+'s team bot\. Write "help"/);
    expect((await alerts(s.token)).linked).toMatchObject({ phone: mobile });
    const [audit] = await q("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'team_whatsapp.link'", [s.tenantId]);
    expect(audit.diff).toMatchObject({ phone: mobile });
    // Used once: from another phone it does nothing.
    const other = phone();
    expect(await ask(s, other, c.text)).toMatch(/^This code isn't valid/);

    // A stylist's code that ran out.
    const asha = await stylist(s, s.staff[0]!);
    expect(await alerts(asha.token)).toMatchObject({ canSummary: false, canSchedule: true, linked: null });
    const old = await code(asha.token);
    await q("UPDATE team_whatsapp SET code_expires_at = now() - interval '1 minute' WHERE code_hash IS NOT NULL AND tenant_id = $1", [s.tenantId]);
    expect(await ask(s, mobile, old.text)).toMatch(/^This code isn't valid/);
    // A new code from the owner's phone: the phone is the stylist's now.
    await link(s, asha.token, mobile);
    expect((await alerts(asha.token)).linked).toMatchObject({ phone: mobile });
    expect((await alerts(s.token)).linked).toBeNull();

    expect(await ask(s, mobile, "help")).toMatch(/^Write:\ntoday — /);
    expect(await ask(s, mobile, "STOP")).toMatch(/^Done: no more messages from this bot\./);
    expect((await alerts(asha.token)).linked).toBeNull();
    // Now "today" from that phone is an ordinary message: the bot doesn't answer it.
    await say(s, mobile, "today");
    await new Promise((r) => setTimeout(r, 300));
    expect(await q("SELECT id FROM notification_log WHERE tenant_id = $1 AND event = 'team_bot' AND body LIKE 'Today%'", [s.tenantId])).toEqual([]);
  });

  it("today, late and done answer a stylist about their own appointments; the owner sees the whole salon; late tells the client and the owner", async () => {
    const s = await waSalon();
    const asha = await stylist(s, s.staff[0]!);
    const mine = phone();
    const boss = phone();
    await link(s, asha.token, mine);
    await link(s, s.token, boss);

    const ann = await client(s, "Ann", { phone: phone() });
    const ben = await client(s, "Ben", { email: uniqueEmail("ben") });
    const now = (await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "10:00"), clientId: ben })).body.id as string;
    const next = (await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "11:00"), clientId: ann })).body.id as string;
    const bela = (await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[1], startsAt: at(TUESDAY, "11:00"), clientId: ann })).body.id as string;
    await place(now, -10 * 60_000);
    await place(next, 40 * 60_000);
    await place(bela, 40 * 60_000);
    const sameDay = istDay(Date.now() - 10 * 60_000) === istDay(Date.now() + 40 * 60_000);

    const own = await ask(s, mine, "today");
    if (sameDay) expect(own).toMatch(/^Today \(.+\): 2 appointments\n.+ Cut · Ben Patel\n.+ Cut · Ann Patel$/);
    expect(own).not.toContain("(Asha)");
    const all = await ask(s, boss, "Today");
    // Time order (Ann's two at the same time in either order).
    if (sameDay) expect(all.split("\n").slice(1).map((l) => l.replace(/^.+? Cut · /, ""))).toEqual(["Ben Patel (Asha)", ...[...all.matchAll(/Ann Patel \((Asha|Bela)\)/g)].map((m) => m[0])]);
    if (sameDay) expect([...all.matchAll(/Ann Patel \((Asha|Bela)\)/g)].map((m) => m[1]).sort()).toEqual(["Asha", "Bela"]);
    // The owner has no calendar of their own to be late for.
    expect(await ask(s, boss, "late 5")).toMatch(/^This works for staff with their own calendar\./);

    expect(await ask(s, mine, "late")).toMatch(/^Write late with the minutes, from 1 to 120/);
    expect(await ask(s, mine, "late 500")).toMatch(/^Write late with the minutes/);
    // Ben's began 10 minutes ago and hasn't been checked in: he's the one waiting for her (Ann's is later).
    expect(await ask(s, mine, "late 10 min")).toMatch(/^Told Ben you're running about 10 minutes late for /);
    const told = await until(() => q("SELECT channel, recipient, body FROM notification_log WHERE tenant_id = $1 AND event = 'running_late'", [s.tenantId]), (x) => x.length > 0);
    expect(told.map((l) => l.channel)).toEqual(["email"]);
    expect(told[0].body).toMatch(/^Hi Ben, Asha is running about 10 minutes late for your Cut at .+ today\./);
    const bell = await q("SELECT n.type, n.title FROM in_app_notifications n JOIN memberships m ON m.user_id = n.user_id AND m.tenant_id = n.tenant_id WHERE n.tenant_id = $1 AND m.role = 'owner'", [s.tenantId]);
    expect(bell).toContainEqual({ type: "staff_late", title: "Asha is running 10 min late" });

    // done: the one she's on (Ben's) is finished; the stylist can't finish someone else's.
    expect(await ask(s, mine, "done")).toMatch(/^Marked as finished: .+ Cut with Ben\.$/);
    expect((await q("SELECT status FROM appointments WHERE id = $1", [now]))[0].status).toBe("completed");
    expect((await q("SELECT status FROM appointments WHERE id = $1", [bela]))[0].status).not.toBe("completed");
    expect(await ask(s, mine, "done")).toMatch(/^There's no appointment of yours to mark as finished/);
  });

  it("the tick sends tomorrow's schedule in the evening and the morning summary, once each, as approved templates; new online bookings too", async () => {
    const s = await waSalon(["daily_summary", "staff_schedule", "new_booking"]);
    const asha = await stylist(s, s.staff[0]!);
    const bela = await stylist(s, s.staff[1]!);
    const [mine, hers, boss] = [phone(), phone(), phone()];
    await link(s, asha.token, mine);
    await link(s, bela.token, hers);
    await link(s, s.token, boss);
    // Bela doesn't want her schedule.
    expect((await call(h, "PATCH", "/me/whatsapp-alerts", { token: bela.token, body: { schedule: false } })).body).toMatchObject({ schedule: false });

    const ann = await client(s, "Ann");
    const ben = await client(s, "Ben");
    await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "10:00"), clientId: ann });
    await book(s, { serviceIds: [s.svc.colour], staffId: s.staff[0], startsAt: at(TUESDAY, "11:00"), clientId: ben });
    await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[1], startsAt: at(TUESDAY, "12:00"), clientId: ann });
    const tick = async (when: string) => (await call(h, "POST", "/dev/team-bot/tick", { origin: null, body: { at: when } })).body as { queued: number };
    // Only the messages for the test's own day: the bot's real 15-minute tick runs too, and may send today's summary.
    const log = (event: string) =>
      q("SELECT recipient, body, payload FROM notification_log WHERE tenant_id = $1 AND event = $2 AND (event = 'new_booking' OR dedupe_key LIKE $3) ORDER BY created_at", [s.tenantId, event, `${event}:${TUESDAY}:%`]);

    // 13:00 the day before: nothing.
    await tick(at(MONDAY, "13:00"));
    expect(await log("staff_schedule")).toEqual([]);
    // 19:00: Asha's schedule for Tuesday.
    await tick(at(MONDAY, "19:00"));
    const sched = await log("staff_schedule");
    expect(sched.map((l) => l.recipient)).toEqual([mine]);
    expect(sched[0].body).toMatch(/^Hi Asha, your schedule for tomorrow \(.+\) at .+: 2 appointments\. 10:00.* Cut \(Ann\) · 11:00.* Colour \(Ben\)\. Reply "tomorrow"/);
    expect(sched[0].payload).toMatchObject({ template: "staff_schedule_v1", language: "en" });
    const wa = await until(() => sent(s), (x) => x.some((c) => (c.body.template as { name?: string } | undefined)?.name === "staff_schedule_v1"));
    expect(wa.filter((c) => (c.body.template as { name?: string } | undefined)?.name === "staff_schedule_v1").map((c) => c.body.to)).toEqual([mine.slice(1)]);
    // Again at 19:15: already sent.
    await tick(at(MONDAY, "19:15"));
    expect(await log("staff_schedule")).toHaveLength(1);

    // 09:00 on Tuesday: the owner's summary.
    await tick(at(TUESDAY, "09:00"));
    const sum = await log("daily_summary");
    expect(sum.map((l) => l.recipient)).toEqual([boss]);
    expect(sum[0].body).toMatch(/^Good morning! Today at .+ \(.+\): 3 appointments, the first at 10:00.*\. Yesterday: 0 finished, 0 no-shows, ₹0\.00 in sales\.$/);
    await tick(at(TUESDAY, "09:30"));
    expect(await log("daily_summary")).toHaveLength(1);

    // An online booking: the owner hears of it on WhatsApp too (Asha and Bela don't: that's the owner's and managers').
    const slug = (await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))[0].slug as string;
    const r = await call(h, "POST", `/public/${slug}/bookings`, { origin: null, ip: freshIp(), body: { serviceIds: [s.svc.cut], staffId: s.staff[1], startsAt: at(TUESDAY, "15:00"), firstName: "Cara", lastName: "Rao", phone: phone().replace("+91", "") } });
    expect(r.status).toBe(201);
    const nb = await until(() => log("new_booking"), (x) => x.some((l) => l.recipient === boss));
    expect(nb.filter((l) => l.recipient.startsWith("+")).map((l) => l.recipient)).toEqual([boss]);
    expect(nb.find((l) => l.recipient === boss)!.payload).toMatchObject({ template: "new_booking_v1" });
  });
});
