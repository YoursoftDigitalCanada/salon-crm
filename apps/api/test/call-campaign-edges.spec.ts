// QA edge cases for Phase 13 voice campaigns (the campaign dialer), on top of call-campaigns.spec.ts: the purpose's
// limits, switching channels, isolation on every id route, roles, consent at send time (the two-year line, SMS-only,
// deleted, no / bad phone), batches over 50 and re-runs, deleting / unscheduling after sending, and the stats from
// every outbound_calls status.
import { randomInt } from "node:crypto";
import { ROLE_PERMISSIONS } from "@salon/shared";
import { type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, uniqueEmail } from "./support";
import { CampaignsService } from "../src/modules/messaging/campaigns.service";

let h: Harness;
let svc: CampaignsService;
beforeAll(async () => {
  h = await openHarness();
  svc = h.app.get(CampaignsService);
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const phone = () => `+1416${String(randomInt(1_000_000, 9_999_999))}`;

async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { lastName: "Edge", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
async function line(s: Salon, status = "live") {
  const [a] = await q("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', $2) RETURNING id", [s.tenantId, status]);
  const [n] = await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id) VALUES ($1, 'twilio', $2, $3) RETURNING id", [s.tenantId, `+1514${String(randomInt(1_000_000, 9_999_999))}`, a.id]);
  return { agentId: a.id as string, numberId: n.id as string };
}
const purpose = { name: "Open day calls", channel: "voice", body: "Invite the client to our open day this Saturday." };
async function create(s: Salon, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/campaigns", { token: s.token, body: { ...purpose, ...body } });
  if (r.status !== 201) throw new Error(`campaign: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
const get = (s: Salon, id: string) => call(h, "GET", `/campaigns/${id}`, { token: s.token }).then((r) => r.body);
async function sent(s: Salon, id: string) {
  for (let i = 0; i < 400; i++) {
    const c = await get(s, id);
    if (c.status === "sent") return c;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`campaign ${id} didn't go out: ${JSON.stringify(await get(s, id))}`);
}
const callsOf = (campaignId: string) =>
  q("SELECT client_id, dedupe_key, status::text AS status FROM outbound_calls WHERE campaign_id = $1 ORDER BY client_id", [campaignId]);
/** Schedule it an hour on, then send it as the scan would at `now` (a fixed clock). */
async function sendAt(s: Salon, id: string, now: number) {
  const r = await call(h, "POST", `/campaigns/${id}/send`, { token: s.token, body: { at: new Date(Date.now() + HOUR).toISOString() } });
  expect(r.status).toBe(200);
  await svc.dispatch(s.tenantId, id, now);
  return get(s, id);
}
/** The API's impliedSince: 00:00 UTC of the same day, two years before. */
const impliedSince = (now: number) => {
  const d = new Date(now);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCFullYear(d.getUTCFullYear() - 2);
  return d;
};

describe("a voice campaign's purpose", () => {
  it("is at most 1000 characters (999, 1000 ok; 1001 refused), plain (no {{ or }}), never empty or blank; on create and on edit", async () => {
    const s = await salonIn(h);
    const status = async (body: string, method: "POST" | "PUT" = "POST", id?: string) => {
      const r = await call(h, method, id ? `/campaigns/${id}` : "/campaigns", { token: s.token, body: { ...purpose, body } });
      return [r.status, Object.keys(r.body.error?.fields ?? {})];
    };
    expect(await status("a".repeat(999))).toEqual([201, []]);
    expect(await status("a".repeat(1000))).toEqual([201, []]);
    expect(await status("a".repeat(1001))).toEqual([400, ["body"]]);
    // Trimmed before it's measured: 1000 characters with spaces round them fit.
    const padded = await call(h, "POST", "/campaigns", { token: s.token, body: { ...purpose, body: `  ${"b".repeat(1000)}\n ` } });
    expect(padded.status).toBe(201);
    expect(padded.body.body).toBe("b".repeat(1000));
    for (const b of ["Call {{first_name}} about it", "Mention {{salon}}", "A stray {{ opener", "A stray }} closer", "{{}}"]) expect([b, ...(await status(b))]).toEqual([b, 400, ["body"]]);
    for (const b of ["", " ", "   \n\t  "]) expect([b, ...(await status(b))]).toEqual([b, 400, ["body"]]);
    // Single braces aren't {{words}}: accepted (recorded; the rule is "no {{ or }}").
    expect(await status("Offer {10% off} colour")).toEqual([201, []]);

    const c = await create(s);
    expect(await status("a".repeat(1001), "PUT", c.id)).toEqual([400, ["body"]]);
    expect(await status("Hi {{first_name}}", "PUT", c.id)).toEqual([400, ["body"]]);
    expect(await status("   ", "PUT", c.id)).toEqual([400, ["body"]]);
    expect(await status("a".repeat(1000), "PUT", c.id)).toEqual([200, []]);
  });

  it("switching an email campaign to voice drops its subject; voice to sms takes the text limit and keeps no subject", async () => {
    const s = await salonIn(h);
    const r = await call(h, "POST", "/campaigns", { token: s.token, body: { name: "Mail", channel: "email", subject: "Spring at {{salon}}", body: "Hello {{first_name}}" } });
    expect(r.status).toBe(201);
    const id = r.body.id as string;
    // The email's words are not allowed in a call's purpose.
    expect((await call(h, "PUT", `/campaigns/${id}`, { token: s.token, body: { name: "Mail", channel: "voice", subject: "Spring at {{salon}}", body: "Hello {{first_name}}" } })).status).toBe(400);
    const v = await call(h, "PUT", `/campaigns/${id}`, { token: s.token, body: { name: "Call", channel: "voice", subject: "Spring at {{salon}}", body: "Invite them in." } });
    expect(v.status).toBe(200);
    expect(v.body).toEqual(expect.objectContaining({ channel: "voice", subject: null, templateId: null, body: "Invite them in." }));
    expect((await get(s, id)).stats.calls).toEqual({ queued: 0, answered: 0, voicemail: 0, noAnswer: 0, failed: 0, skipped: 0 });
    const row = (await q("SELECT channel::text AS channel, subject, template_id FROM campaigns WHERE id = $1", [id]))[0];
    expect(row).toEqual({ channel: "voice", subject: null, template_id: null });

    // voice → sms: a 1000-character purpose is too long for a text (640).
    expect((await call(h, "PUT", `/campaigns/${id}`, { token: s.token, body: { name: "Call", channel: "sms", body: "c".repeat(1000) } })).status).toBe(400);
    const t = await call(h, "PUT", `/campaigns/${id}`, { token: s.token, body: { name: "Text", channel: "sms", subject: "ignored", body: "Hi {{first_name}}, open day Saturday." } });
    expect(t.status).toBe(200);
    expect(t.body).toEqual(expect.objectContaining({ channel: "sms", subject: null }));
    expect(t.body.stats.calls).toBeUndefined();
  });

  it("a scheduled email campaign edited into a voice one (no AI line) goes back to draft when due, with nothing queued", async () => {
    const s = await salonIn(h);
    await client(s, { firstName: "Ana", phone: phone(), email: uniqueEmail("ana"), optInMarketing: true });
    const r = await call(h, "POST", "/campaigns", { token: s.token, body: { name: "Mail", channel: "email", subject: "Hi", body: "Hello" } });
    expect((await call(h, "POST", `/campaigns/${r.body.id}/send`, { token: s.token, body: { at: new Date(Date.now() + HOUR).toISOString() } })).status).toBe(200);
    const put = await call(h, "PUT", `/campaigns/${r.body.id}`, { token: s.token, body: purpose });
    expect(put.body).toEqual(expect.objectContaining({ status: "scheduled", channel: "voice" }));
    await svc.dispatch(s.tenantId, r.body.id, Date.now() + 2 * HOUR);
    expect(await get(s, r.body.id)).toEqual(expect.objectContaining({ status: "draft", stats: expect.objectContaining({ error: "channel_off" }) }));
    expect(await callsOf(r.body.id)).toEqual([]);
  });
});

describe("who may see and change voice campaigns", () => {
  it("another salon gets 404 on every route that takes a campaign id", async () => {
    const s = await salonIn(h);
    const c = await create(s);
    const outsider = await salonIn(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/campaigns/${c.id}` },
      { method: "PUT", url: `/campaigns/${c.id}`, body: purpose },
      { method: "POST", url: `/campaigns/${c.id}/send`, body: {} },
      { method: "POST", url: `/campaigns/${c.id}/send`, body: { at: new Date(Date.now() + HOUR).toISOString() } },
      { method: "POST", url: `/campaigns/${c.id}/unschedule` },
      { method: "POST", url: `/campaigns/${c.id}/whatsapp` },
      { method: "GET", url: `/campaigns/${c.id}/recipients` },
      { method: "DELETE", url: `/campaigns/${c.id}` },
    ]);
    expect((await get(s, c.id)).status).toBe("draft");
  });

  it("front desk and staff follow the role table (no campaigns.manage: 403 on every route); a manager may", async () => {
    const s = await salonIn(h);
    await line(s);
    const c = await create(s);
    const routes = (id: string) => [
      ["GET", "/campaigns", undefined],
      ["GET", "/campaigns/audience?channel=voice", undefined],
      ["POST", "/campaigns", purpose],
      ["GET", `/campaigns/${id}`, undefined],
      ["PUT", `/campaigns/${id}`, purpose],
      ["POST", `/campaigns/${id}/send`, { at: new Date(Date.now() + HOUR).toISOString() }],
      ["POST", `/campaigns/${id}/unschedule`, undefined],
      ["GET", `/campaigns/${id}/recipients`, undefined],
      ["DELETE", `/campaigns/${id}`, undefined],
    ] as const;
    for (const role of ["receptionist", "staff"] as const) {
      const m = await joinAs(h, s.token, role);
      const allowed = ROLE_PERMISSIONS[role].includes("campaigns.manage");
      expect([role, allowed]).toEqual([role, false]);
      for (const [method, url, body] of routes(c.id)) {
        const r = await call(h, method, url, { token: m.token, body });
        expect([role, method, url, r.status]).toEqual([role, method, url, 403]);
      }
    }
    expect(await get(s, c.id)).toEqual(expect.objectContaining({ status: "draft", body: purpose.body }));
    expect((await q("SELECT count(*)::int AS n FROM campaigns WHERE tenant_id = $1", [s.tenantId]))[0].n).toBe(1);

    expect(ROLE_PERMISSIONS.manager).toContain("campaigns.manage");
    const mgr = await joinAs(h, s.token, "manager");
    expect((await call(h, "GET", `/campaigns/${c.id}`, { token: mgr.token })).status).toBe(200);
    expect((await call(h, "POST", "/campaigns", { token: mgr.token, body: purpose })).status).toBe(201);
  });
});

describe("consent and contact when it goes out", () => {
  it("implied consent: a paid visit exactly two years back or a day inside counts, a day before doesn't; SMS-only, deleted, no phone and non-E.164 are left out", async () => {
    const s = await salonIn(h);
    await line(s);
    // Two hours ahead, but never past today's UTC midnight: the audience count below uses the real clock, and the
    // implied-consent line is 00:00 UTC of the day two years back, so both must fall on the same UTC day (between
    // 22:00 and 24:00 UTC "+2 h" used to move the line a day and the count disagreed).
    const lastOfToday = new Date().setUTCHours(23, 59, 0, 0);
    const now = Math.max(Date.now() + 1000, Math.min(Date.now() + 2 * HOUR, lastOfToday));
    const twoYears = new Date(now);
    twoYears.setUTCFullYear(twoYears.getUTCFullYear() - 2);
    const since = impliedSince(now);
    const visit = async (name: string, at: Date) => {
      const id = await client(s, { firstName: name, phone: phone() });
      await q("UPDATE clients SET last_visit_at = $2 WHERE id = $1", [id, at]);
      return id;
    };
    const exact = await visit("Exact", twoYears);
    const dayInside = await visit("Inside", new Date(twoYears.getTime() + DAY));
    const dayOutside = await visit("Outside", new Date(twoYears.getTime() - DAY));
    // The line is 00:00 UTC of that day: on it counts, a millisecond before doesn't.
    const onLine = await visit("Line", since);
    const justBefore = await visit("Before", new Date(since.getTime() - 1));
    const smsOnly = await client(s, { firstName: "SmsOnly", phone: phone(), optInSms: true });
    const emailOnly = await client(s, { firstName: "EmailOnly", phone: phone(), email: uniqueEmail("eo"), optInEmail: true });
    const whatsOnly = await client(s, { firstName: "WaOnly", phone: phone(), optInWhatsapp: true });
    // A visit inside two years but unsubscribed since: no.
    const unsub = await visit("Unsub", new Date(now - 30 * DAY));
    await q("UPDATE clients SET marketing_unsubscribed_at = now() WHERE id = $1", [unsub]);
    const deleted = await client(s, { firstName: "Deleted", phone: phone(), optInMarketing: true });
    await q("UPDATE clients SET deleted_at = now() WHERE id = $1", [deleted]);
    const noPhone = await client(s, { firstName: "NoPhone", email: uniqueEmail("np"), optInMarketing: true });
    const local = await client(s, { firstName: "Local", phone: phone(), optInMarketing: true });
    await q("UPDATE clients SET phone_e164 = '4165550123' WHERE id = $1", [local]);

    const aud = (await call(h, "GET", "/campaigns/audience?channel=voice", { token: s.token })).body;
    // 11 live clients; 9 with an E.164 number. (The audience uses the real clock: the same clients count.)
    expect(aud).toEqual({ total: 11, reachable: 9, consenting: 3, connected: true });

    const c = await create(s);
    const done = await sendAt(s, c.id, now);
    expect(done.status).toBe("sent");
    expect(done.stats).toEqual(expect.objectContaining({ audience: 11, noContact: 2, noConsent: 6, dnd: 0, recipients: 3 }));
    expect((await callsOf(c.id)).map((r) => r.client_id).sort()).toEqual([exact, dayInside, onLine].sort());
    for (const x of [dayOutside, justBefore, smsOnly, emailOnly, whatsOnly, unsub, deleted, noPhone, local])
      expect((await callsOf(c.id)).find((r) => r.client_id === x)).toBeUndefined();
  });
});

describe("batches", () => {
  it("an audience of 120 (3 batches of 50) is queued once each; a re-run after a stop mid-way and two runs at once queue nothing twice", async () => {
    const s = await salonIn(h);
    await line(s);
    const N = 120;
    const base = randomInt(100_000, 800_000);
    await q(
      `INSERT INTO clients (tenant_id, first_name, last_name, phone_e164, opt_in_marketing)
       SELECT $1, 'Bulk' || g, 'Edge', '+1647' || ($2::int + g)::text, true FROM generate_series(1, $3::int) g`,
      [s.tenantId, base, N],
    );
    const c = await create(s);
    expect((await call(h, "POST", `/campaigns/${c.id}/send`, { token: s.token, body: {} })).status).toBe(200);
    const done = await sent(s, c.id);
    expect(done.stats).toEqual(expect.objectContaining({ audience: N, noContact: 0, noConsent: 0, dnd: 0, recipients: N }));
    expect(done.stats.calls.queued).toBe(N);
    let rows = await callsOf(c.id);
    expect(rows).toHaveLength(N);
    expect(new Set(rows.map((r) => r.client_id)).size).toBe(N);
    for (const r of rows) expect(r.dedupe_key).toBe(`campaign:${c.id}:${r.client_id}`);

    // A stop after the first batch: batches 2 and 3 never written (ids in send order, ascending).
    const ids = (await q("SELECT id FROM clients WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY id", [s.tenantId])).map((r) => r.id as string);
    const lost = ids.slice(50);
    await q("DELETE FROM outbound_calls WHERE campaign_id = $1 AND client_id = ANY($2::uuid[])", [c.id, lost]);
    await q("DELETE FROM campaign_recipients WHERE campaign_id = $1 AND client_id = ANY($2::uuid[])", [c.id, lost]);
    await q("UPDATE campaigns SET status = 'sending' WHERE id = $1", [c.id]);
    expect(await callsOf(c.id)).toHaveLength(50);
    await svc.tick(Date.now() + 11 * 60_000);
    expect((await get(s, c.id)).status).toBe("sent");
    rows = await callsOf(c.id);
    expect(rows).toHaveLength(N);
    expect(new Set(rows.map((r) => r.client_id)).size).toBe(N);
    expect((await q("SELECT count(*)::int AS n FROM campaign_recipients WHERE campaign_id = $1", [c.id]))[0].n).toBe(N);

    // Another campaign, due now, dispatched twice at once (two API pods' scans): still one call each.
    const c2 = await create(s, { name: "Twice" });
    expect((await call(h, "POST", `/campaigns/${c2.id}/send`, { token: s.token, body: { at: new Date(Date.now() + 1500).toISOString() } })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 1600));
    await Promise.all([svc.dispatch(s.tenantId, c2.id), svc.dispatch(s.tenantId, c2.id)]);
    expect((await get(s, c2.id)).status).toBe("sent");
    const rows2 = await callsOf(c2.id);
    expect(rows2).toHaveLength(N);
    expect(new Set(rows2.map((r) => r.client_id)).size).toBe(N);
  }, 60_000);
});

describe("after it's sent", () => {
  it("can't be unscheduled (409); deleting it is allowed and its pending calls stay queued for the dialler (recorded)", async () => {
    const s = await salonIn(h);
    await line(s);
    for (const n of ["Ana", "Bo"]) await client(s, { firstName: n, phone: phone(), optInMarketing: true });
    const c = await create(s);
    await call(h, "POST", `/campaigns/${c.id}/send`, { token: s.token, body: {} });
    await sent(s, c.id);
    const un = await call(h, "POST", `/campaigns/${c.id}/unschedule`, { token: s.token });
    expect([un.status, un.body.error?.code]).toEqual([409, "NOT_SCHEDULED"]);
    // Sending: can't be deleted.
    await q("UPDATE campaigns SET status = 'sending' WHERE id = $1", [c.id]);
    expect((await call(h, "DELETE", `/campaigns/${c.id}`, { token: s.token })).status).toBe(409);
    await q("UPDATE campaigns SET status = 'sent' WHERE id = $1", [c.id]);

    expect((await call(h, "DELETE", `/campaigns/${c.id}`, { token: s.token })).status).toBe(200);
    expect((await call(h, "GET", `/campaigns/${c.id}`, { token: s.token })).status).toBe(404);
    expect((await call(h, "GET", `/campaigns/${c.id}/recipients`, { token: s.token })).status).toBe(404);
    // Phase 13 review item 1 (coordinator's instruction): deleting the campaign cancels its not-yet-dialled calls.
    expect((await callsOf(c.id)).map((r) => r.status)).toEqual(["cancelled", "cancelled"]);
  });

  it("the line going away after it's sent changes nothing on the API side: its calls stay queued (the dialler decides)", async () => {
    const s = await salonIn(h);
    const { agentId, numberId } = await line(s);
    await client(s, { firstName: "Ana", phone: phone(), optInMarketing: true });
    const c = await create(s);
    await call(h, "POST", `/campaigns/${c.id}/send`, { token: s.token, body: {} });
    await sent(s, c.id);
    await q("UPDATE agents SET status = 'paused' WHERE id = $1", [agentId]);
    await q("UPDATE phone_numbers SET status = 'inactive' WHERE id = $1", [numberId]);
    const g = await get(s, c.id);
    expect([g.status, g.stats.calls.queued]).toEqual(["sent", 1]);
    expect((await call(h, "GET", "/campaigns/audience?channel=voice", { token: s.token })).body.connected).toBe(false);
  });
});

describe("stats from outbound_calls", () => {
  it("every status lands in one bucket and the buckets add up to the audience minus the send-time skips", async () => {
    const s = await salonIn(h);
    await line(s);
    const dndPhone = phone();
    await q("INSERT INTO dnd_registry_cache (e164, is_dnd, checked_at) VALUES ($1, true, now()) ON CONFLICT (e164) DO UPDATE SET is_dnd = true", [dndPhone]);
    try {
      const plan: Array<[string, string]> = [
        ["Pending", "status = 'pending'"],
        ["Scheduled", "status = 'scheduled'"],
        ["Dialing", "status = 'dialing'"],
        ["InProgress", "status = 'in_progress'"],
        ["Booked", "status = 'completed', outcome = 'booked'"],
        ["NoOutcome", "status = 'completed', outcome = NULL"],
        ["Voicemail", "status = 'completed', outcome = 'voicemail'"],
        ["NoAnswer", "status = 'failed', status_reason = 'no-answer (attempt 3 of 3)'"],
        ["Busy", "status = 'failed', status_reason = 'busy (attempt 3 of 3)'"],
        ["Failed", "status = 'failed', status_reason = 'Twilio: invalid number'"],
        ["FailedNull", "status = 'failed', status_reason = NULL"],
        ["Cancelled", "status = 'cancelled'"],
        ["Skipped", "status = 'skipped', status_reason = 'The client unsubscribed'"],
        ["Retrying", "status = 'pending', status_reason = 'busy', attempts = 1"],
      ];
      const ids: Record<string, string> = {};
      for (const [n] of plan) ids[n] = await client(s, { firstName: n, phone: phone(), optInMarketing: true });
      // Send-time skips: no phone, no consent, DND.
      await client(s, { firstName: "Zz no phone", email: uniqueEmail("zz"), optInMarketing: true });
      await client(s, { firstName: "Zz no consent", phone: phone() });
      await client(s, { firstName: "Zz dnd", phone: dndPhone, optInMarketing: true });

      const c = await create(s);
      await call(h, "POST", `/campaigns/${c.id}/send`, { token: s.token, body: {} });
      const first = await sent(s, c.id);
      expect(first.stats).toEqual(expect.objectContaining({ audience: plan.length + 3, noContact: 1, noConsent: 1, dnd: 1 }));
      for (const [n, sql] of plan) await q(`UPDATE outbound_calls SET ${sql} WHERE campaign_id = $1 AND client_id = $2`, [c.id, ids[n]]);

      const g = await get(s, c.id);
      expect(g.stats.calls).toEqual({ queued: 5, answered: 2, voicemail: 1, noAnswer: 2, failed: 3, skipped: 1 });
      const sum = Object.values(g.stats.calls as Record<string, number>).reduce((a, b) => a + b, 0);
      expect(sum).toBe(g.stats.audience - g.stats.noContact - g.stats.noConsent - g.stats.dnd);
      expect(g.stats).toEqual(expect.objectContaining({ recipients: plan.length, queued: 5, sent: 3, failed: 5, opened: 0, clicked: 0 }));

      const rec = await call(h, "GET", `/campaigns/${c.id}/recipients?limit=100`, { token: s.token });
      expect(rec.body.total).toBe(plan.length);
      const by = Object.fromEntries(rec.body.data.map((x: { client: { name: string }; status: string }) => [x.client.name.replace(/ Edge$/, ""), x.status]));
      expect(by).toEqual({
        Pending: "queued",
        Scheduled: "queued",
        Dialing: "queued",
        InProgress: "queued",
        Retrying: "queued",
        Booked: "answered",
        NoOutcome: "answered",
        Voicemail: "voicemail",
        NoAnswer: "no_answer",
        Busy: "no_answer",
        Failed: "failed",
        FailedNull: "failed",
        Cancelled: "failed",
        Skipped: "skipped",
      });
    } finally {
      await q("DELETE FROM dnd_registry_cache WHERE e164 = $1", [dndPhone]);
    }
  });
});
