// Phase 10 booking events (PLAN.md §2I "Events", §9 reminders.scan; review log #43): a booking made, moved to a new
// time or cancelled tells the client — by email when they have an address, and by one chat channel (their Telegram or
// Viber when linked and the salon's bot is connected, else a text) — in the salon's text or the default, in the
// client's language. Each once per channel. Online bookings skip the confirmation email (the booking page sends its
// own) and tell the owners. Reminders go out a day and an hour before, once, for confirmed bookings only.
import { randomInt } from "node:crypto";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, freshIp, type Harness, openHarness, uniqueEmail } from "./support";
import { EventsService, REMINDER_WINDOWS } from "../src/modules/messaging/events.service";

let h: Harness;
let events: EventsService;
beforeAll(async () => {
  h = await openHarness();
  events = h.app.get(EventsService);
});
afterAll(() => h.close());

const TUESDAY = nextWeekday(2);
const WEDNESDAY = nextWeekday(3);
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9198${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;

type Log = { event: string; channel: string; recipient: string; subject: string | null; body: string; status: string };
/** The salon's log for one booking, oldest first. */
const logOf = (s: Salon, appointmentId: string) =>
  q("SELECT event, channel, recipient, subject, body, status FROM notification_log WHERE tenant_id = $1 AND appointment_id = $2 ORDER BY created_at, channel", [s.tenantId, appointmentId]) as Promise<Log[]>;

async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
async function book(s: Salon, clientId: string, startsAt = at(TUESDAY, "10:00"), staffId = s.staff[0]) {
  const r = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId, startsAt, clientId } });
  if (r.status !== 201) throw new Error(`book: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const salonName = async (s: Salon) => (await q("SELECT name FROM tenants WHERE id = $1", [s.tenantId]))[0].name as string;

describe("booking events", () => {
  it("a booking, a move to a new time and a cancellation each tell the client once, by email and text", async () => {
    const s = await salonIn(h);
    const email = uniqueEmail("maya");
    const mobile = phone();
    const c = await client(s, { email, phone: mobile });
    const id = await book(s, c);
    const salon = await salonName(s);

    let log = await logOf(s, id);
    expect(log.map((l) => [l.event, l.channel, l.recipient])).toEqual([
      ["booking_confirmed", "email", email],
      ["booking_confirmed", "sms", mobile],
    ]);
    expect(log[0]!.subject).toMatch(/^Booking confirmed — Cut at 10:00/);
    expect(log[1]!.body).toMatch(new RegExp(`^Hi Maya, your appointment at ${salon} is confirmed: Cut with Asha on \\w+day, \\d+ \\w+ at 10:00`));
    // Sent: the email to the capture box, the text by the platform's sender (the salon has no Twilio account).
    for (let i = 0; i < 100 && (await logOf(s, id)).some((l) => l.status === "queued"); i++) await new Promise((r) => setTimeout(r, 50));
    expect((await logOf(s, id)).map((l) => l.status)).toEqual(["sent", "sent"]);
    // Asked again: nothing new.
    expect(await events.booking(s.tenantId, id, "booking_confirmed")).toBe(0);

    // Another stylist at the same time: not news. A new time: a message; and back again: another.
    expect((await call(h, "PATCH", `/appointments/${id}/move`, { token: s.token, body: { startsAt: at(TUESDAY, "10:00"), staffId: s.staff[1] } })).status).toBe(200);
    expect(await logOf(s, id)).toHaveLength(2);
    expect((await call(h, "PATCH", `/appointments/${id}/move`, { token: s.token, body: { startsAt: at(TUESDAY, "11:00") } })).status).toBe(200);
    expect((await call(h, "PATCH", `/appointments/${id}/move`, { token: s.token, body: { startsAt: at(TUESDAY, "12:00") } })).status).toBe(200);
    log = await logOf(s, id);
    expect(log.filter((l) => l.event === "booking_rescheduled")).toHaveLength(4);
    expect(log.find((l) => l.event === "booking_rescheduled" && l.channel === "sms")!.body).toMatch(/has moved: Cut with Bela is now on .+ at 11:00/);

    expect((await call(h, "POST", `/appointments/${id}/cancel`, { token: s.token, body: { reason: "Ill" } })).status).toBe(200);
    log = await logOf(s, id);
    expect(log.filter((l) => l.event === "booking_cancelled").map((l) => l.channel)).toEqual(["email", "sms"]);
    expect(log.find((l) => l.event === "booking_cancelled")!.subject).toMatch(/^Booking cancelled — Cut on /);
  });

  it("uses the salon's own text and the client's language; Telegram instead of a text when the bot is connected", async () => {
    const s = await salonIn(h);
    await call(h, "PUT", "/messaging/templates/booking_confirmed", { token: s.token, body: { channel: "telegram", locale: "fr", body: "Salut {{first_name}} ! {{service}}, {{date}} à {{time}}." } });
    const bot = String(randomInt(10_000_000, 99_999_999));
    await call(h, "PUT", "/channels/telegram", { token: s.token, body: { channel: "telegram", botToken: `${bot}:AAH4kq2Zx_9fJ-3vYpQrL8sTn0wEbCdUi` } });
    const c = await client(s, { phone: phone(), locale: "fr" });
    await q("UPDATE clients SET telegram_chat_id = '5550001' WHERE id = $1", [c]);
    const id = await book(s, c);
    const log = await logOf(s, id);
    expect(log.map((l) => [l.channel, l.recipient])).toEqual([["telegram", "5550001"]]);
    // French dates and times as written where the salon is (India here: "10:00").
    expect(log[0]!.body).toMatch(/^Salut Maya ! Cut, mardi \d+ [^ ]+ à 10:00\.$/);

    // A client with only an email and no language: the default, by email only.
    const other = await client(s, { email: uniqueEmail("ann") });
    const id2 = await book(s, other, at(TUESDAY, "12:00"));
    expect((await logOf(s, id2)).map((l) => l.channel)).toEqual(["email"]);
  });

  it("an online booking: no second confirmation email, a text, and an email to the owners; nothing for a past booking or no contact", async () => {
    const s = await salonIn(h);
    const slug = (await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))[0].slug as string;
    const mobile = phone();
    const email = uniqueEmail("online");
    const r = await call(h, "POST", `/public/${slug}/bookings`, {
      origin: null,
      ip: freshIp(),
      body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(WEDNESDAY, "10:00"), firstName: "Ann", lastName: "Rao", phone: mobile.replace("+91", ""), email },
    });
    expect(r.status).toBe(201);
    const id = (await q("SELECT id FROM appointments WHERE tenant_id = $1 AND ref_code = $2", [s.tenantId, r.body.ref]))[0].id as string;
    const log = await logOf(s, id);
    const owner = (await q("SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.tenant_id = $1 AND m.role = 'owner'", [s.tenantId]))[0].email as string;
    expect(log.map((l) => [l.event, l.channel, l.recipient])).toEqual([
      ["booking_confirmed", "sms", mobile],
      ["new_booking", "email", owner],
    ]);
    expect(log[1]!.subject).toMatch(/^New booking — Ann Rao, /);

    const quiet = await client(s, {});
    const none = await book(s, quiet, at(TUESDAY, "15:00"));
    expect(await logOf(s, none)).toEqual([]);
  });

  it("reminders a day and an hour before go out once, for confirmed bookings, where messages are on", async () => {
    const s = await salonIn(h);
    const c = await client(s, { phone: phone() });
    const day = await book(s, c, at(TUESDAY, "10:00"));
    const hour = await book(s, c, at(TUESDAY, "12:00"));
    const pending = await book(s, c, at(TUESDAY, "14:00"));
    const now = Date.now();
    const place = (id: string, ms: number) => q("UPDATE appointments SET starts_at = $2, ends_at = $3 WHERE id = $1", [id, new Date(now + ms), new Date(now + ms + 1_800_000)]);
    await place(day, 24 * 3_600_000);
    await place(hour, 60 * 60_000);
    await place(pending, 24 * 3_600_000 + 60_000);
    await q("UPDATE appointments SET status = 'pending' WHERE id = $1", [pending]);

    await events.scan(now);
    expect((await logOf(s, day)).filter((l) => l.event === "reminder_24h").map((l) => l.channel)).toEqual(["sms"]);
    expect((await logOf(s, day)).find((l) => l.event === "reminder_24h")!.body).toMatch(/^Hi Maya, just a friendly reminder about your appointment tomorrow at .+: Cut with Asha at /);
    expect((await logOf(s, hour)).filter((l) => l.event === "reminder_1h")).toHaveLength(1);
    expect((await logOf(s, pending)).filter((l) => l.event.startsWith("reminder"))).toEqual([]);
    // The next scan (5 minutes on) finds them again: still once.
    await events.scan(now + 5 * 60_000);
    expect((await logOf(s, day)).filter((l) => l.event === "reminder_24h")).toHaveLength(1);
    expect((await logOf(s, hour)).filter((l) => l.event === "reminder_1h")).toHaveLength(1);
    expect(REMINDER_WINDOWS.reminder_24h.to - REMINDER_WINDOWS.reminder_24h.from).toBeGreaterThan(5 * 60_000);

    // Messages switched off: no reminders.
    const later = await book(s, c, at(WEDNESDAY, "10:00"));
    await place(later, 23.5 * 3_600_000);
    await q("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, 'notifications') WHERE id = $1", [s.tenantId]);
    await events.scan(now);
    expect((await logOf(s, later)).filter((l) => l.event.startsWith("reminder"))).toEqual([]);
  });
});
