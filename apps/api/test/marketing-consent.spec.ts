// CASL marketing consent (PLAN.md §2I "Opt-in flags per channel (marketing vs transactional), unsubscribe links",
// review log #44): every change to a client's opt-ins is recorded with where it came from; marketing goes out with
// express consent, or implied consent from a purchase in the last two years, and never after an unsubscribe; every
// marketing message carries the salon's name, how to reach it and an unsubscribe link that works without signing in.
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, freshIp, type Harness, openHarness, uniqueEmail } from "./support";
import { impliedSince, MarketingConsentService } from "../src/modules/messaging/marketing-consent.service";
import { NotifyService } from "../src/modules/messaging/notify.service";
import { withTenant } from "@salon/db";

let h: Harness;
let consent: MarketingConsentService;
let notify: NotifyService;
beforeAll(async () => {
  h = await openHarness();
  consent = h.app.get(MarketingConsentService);
  notify = h.app.get(NotifyService);
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const tokenOf = (url: string) => url.split("/unsubscribe/")[1]!;

async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const can = (s: Salon, id: string, channel: "email" | "sms", now = Date.now()) => withTenant(h.prisma, s.tenantId, (tx) => consent.canMarket(tx, s.tenantId, id, channel, now));

describe("marketing consent", () => {
  it("records each opt-in change: who, from where, and what was agreed to", async () => {
    const s = await salonIn(h);
    const id = await client(s, { email: uniqueEmail("maya"), optInMarketing: true });
    let r = await call(h, "GET", `/clients/${id}/marketing-consents`, { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body.data.map((c: { channel: string; granted: boolean; source: string }) => [c.channel, c.granted, c.source])).toEqual([["marketing", true, "staff"]]);
    expect(r.body.data[0].by).toBeTruthy();

    expect((await call(h, "PATCH", `/clients/${id}`, { token: s.token, body: { optInMarketing: false } })).status).toBe(200);
    r = await call(h, "GET", `/clients/${id}/marketing-consents`, { token: s.token });
    expect(r.body.data.map((c: { granted: boolean }) => c.granted)).toEqual([false, true]);
    // Not a change: nothing recorded.
    expect((await call(h, "PATCH", `/clients/${id}`, { token: s.token, body: { optInMarketing: false, firstName: "Maia" } })).status).toBe(200);
    expect((await call(h, "GET", `/clients/${id}/marketing-consents`, { token: s.token })).body.data).toHaveLength(2);

    // The booking page's tick box: its source and its words.
    const slug = (await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))[0].slug as string;
    const email = uniqueEmail("online");
    const b = await call(h, "POST", `/public/${slug}/bookings`, {
      origin: null,
      ip: freshIp(),
      body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(nextWeekday(3), "10:00"), firstName: "Ann", lastName: "Rao", phone: `98${String(Date.now()).slice(-8)}`, email, optInMarketing: true },
    });
    expect(b.status).toBe(201);
    const online = (await q("SELECT id FROM clients WHERE tenant_id = $1 AND email = $2", [s.tenantId, email]))[0].id as string;
    const o = await call(h, "GET", `/clients/${online}/marketing-consents`, { token: s.token });
    expect(o.body.data).toEqual([expect.objectContaining({ channel: "marketing", granted: true, source: "booking_page", wording: 'Booking page tick box: "Send me offers and news"', by: null })]);

    // Another salon can't read it.
    const other = await salonIn(h);
    expect((await call(h, "GET", `/clients/${id}/marketing-consents`, { token: other.token })).status).toBe(404);
  });

  it("express consent, implied consent from a purchase in the last two years, and nothing after an unsubscribe", async () => {
    const s = await salonIn(h);
    const now = Date.parse("2026-12-08T10:00:00Z");
    expect(impliedSince(now).toISOString()).toBe("2024-12-08T00:00:00.000Z");

    const id = await client(s, { email: uniqueEmail("c") });
    expect(await can(s, id, "email", now)).toEqual({ ok: false, reason: expect.stringMatching(/no purchase in the last two years/) });
    await q("UPDATE clients SET last_visit_at = '2024-12-08T00:00:00Z' WHERE id = $1", [id]);
    expect(await can(s, id, "email", now)).toEqual({ ok: true, basis: "implied" });
    await q("UPDATE clients SET last_visit_at = '2024-12-07T23:59:59Z' WHERE id = $1", [id]);
    expect((await can(s, id, "email", now)).ok).toBe(false);

    // Per channel: a text opt-in doesn't cover email.
    await q("UPDATE clients SET opt_in_sms = true WHERE id = $1", [id]);
    expect(await can(s, id, "sms", now)).toEqual({ ok: true, basis: "express" });
    expect((await can(s, id, "email", now)).ok).toBe(false);

    // An unsubscribe ends implied consent too; opting in again at the salon brings it back.
    await q("UPDATE clients SET last_visit_at = now() WHERE id = $1", [id]);
    await consent.unsubscribe(tokenOf(consent.unsubscribeUrl(s.tenantId, id)), "127.0.0.1");
    expect(await can(s, id, "sms")).toEqual({ ok: false, reason: "The client unsubscribed" });
    expect((await can(s, id, "email")).ok).toBe(false);
    expect((await call(h, "PATCH", `/clients/${id}`, { token: s.token, body: { optInEmail: true } })).status).toBe(200);
    expect(await can(s, id, "email")).toEqual({ ok: true, basis: "express" });
  });

  it("the unsubscribe link: no sign-in, one press, every channel, recorded and audited; a forged link finds nothing", async () => {
    const s = await salonIn(h);
    const id = await client(s, { email: uniqueEmail("u"), optInMarketing: true, optInEmail: true, optInSms: true });
    const url = consent.unsubscribeUrl(s.tenantId, id);
    expect(url).toMatch(/^http:\/\/localhost:5174\/unsubscribe\/[0-9a-f]{64}\.[\w-]{22}$/);
    const token = tokenOf(url);
    const name = (await q("SELECT name FROM tenants WHERE id = $1", [s.tenantId]))[0].name as string;

    let r = await call(h, "GET", `/public/unsubscribe/${token}`, { origin: null });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ salon: name, website: expect.stringMatching(/^http:\/\/localhost:5174\/b\//), address: null, phone: null, unsubscribed: false });

    r = await call(h, "POST", `/public/unsubscribe/${token}`, { origin: null, ip: freshIp() });
    expect(r.status).toBe(200);
    expect(r.body.unsubscribed).toBe(true);
    const c = (await q("SELECT opt_in_marketing, opt_in_email, opt_in_sms, marketing_unsubscribed_at FROM clients WHERE id = $1", [id]))[0];
    expect([c.opt_in_marketing, c.opt_in_email, c.opt_in_sms, c.marketing_unsubscribed_at !== null]).toEqual([false, false, false, true]);
    const rows = await q("SELECT channel, granted, source FROM marketing_consents WHERE client_id = $1 AND source = 'unsubscribe_link' ORDER BY channel", [id]);
    expect(rows).toEqual([
      { channel: "email", granted: false, source: "unsubscribe_link" },
      { channel: "marketing", granted: false, source: "unsubscribe_link" },
      { channel: "sms", granted: false, source: "unsubscribe_link" },
    ]);
    expect((await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'client.unsubscribe' AND entity_id = $2", [s.tenantId, id]))[0].n).toBe(1);

    // Pressed again: still unsubscribed, the first time kept.
    const first = c.marketing_unsubscribed_at as Date;
    expect((await call(h, "POST", `/public/unsubscribe/${token}`, { origin: null, ip: freshIp() })).body.unsubscribed).toBe(true);
    expect((await q("SELECT marketing_unsubscribed_at FROM clients WHERE id = $1", [id]))[0].marketing_unsubscribed_at).toEqual(first);

    // Forged: another client's id with this signature, a changed signature, rubbish.
    const other = await client(s, { optInMarketing: true });
    const forged = `${token.split(".")[0]!.slice(0, 32)}${other.replace(/-/g, "")}.${token.split(".")[1]}`;
    const flipped = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
    for (const bad of [forged, flipped, "nope", `${"0".repeat(64)}.${"A".repeat(22)}`]) {
      const x = await call(h, "POST", `/public/unsubscribe/${encodeURIComponent(bad)}`, { origin: null, ip: freshIp() });
      expect([bad, x.status]).toEqual([bad, 404]);
    }
    expect((await q("SELECT opt_in_marketing FROM clients WHERE id = $1", [other]))[0].opt_in_marketing).toBe(true);
  });

  it("marketing is checked again when it's sent, and carries the salon's name, contact and the unsubscribe link", async () => {
    const s = await salonIn(h);
    const email = uniqueEmail("m");
    const id = await client(s, { email, optInMarketing: true });
    await q("UPDATE branches SET address = '12 MG Road', city = 'Bengaluru', phone = '+918041234567' WHERE tenant_id = $1", [s.tenantId]);
    const footer = await withTenant(h.prisma, s.tenantId, (tx) => consent.footer(tx, s.tenantId, id, "en"));
    const name = (await q("SELECT name FROM tenants WHERE id = $1", [s.tenantId]))[0].name as string;
    expect(footer.split("\n")).toEqual([
      expect.stringMatching(new RegExp(`^Sent by ${name} · 12 MG Road, Bengaluru · \\+918041234567 · http://localhost:5174/b/`)),
      `Unsubscribe: ${consent.unsubscribeUrl(s.tenantId, id)}`,
    ]);

    const queue = (key: string) =>
      withTenant(h.prisma, s.tenantId, (tx) => notify.add(tx, s.tenantId, { event: "reactivation", channel: "email", recipient: email, dedupeKey: key, subject: "We miss you", body: `Come back!\n\n${footer}`, clientId: id }));
    const ok = (await queue(`reactivation:${id}:a`))!;
    expect((await notify.attempt(s.tenantId, ok, { once: true }))!.status).toBe("sent");

    // Unsubscribed while a message waited: it isn't sent, and won't be tried again.
    const late = (await queue(`reactivation:${id}:b`))!;
    await consent.unsubscribe(tokenOf(consent.unsubscribeUrl(s.tenantId, id)), "127.0.0.1");
    expect(await notify.attempt(s.tenantId, late)).toEqual({ status: "failed", error: "Not sent: The client unsubscribed", providerId: null });
    // Service messages still go.
    const svc = (await withTenant(h.prisma, s.tenantId, (tx) => notify.add(tx, s.tenantId, { event: "booking_confirmed", channel: "email", recipient: email, dedupeKey: `x:${id}`, subject: "Booked", body: "See you", clientId: id })))!;
    expect((await notify.attempt(s.tenantId, svc, { once: true }))!.status).toBe("sent");
  });
});
