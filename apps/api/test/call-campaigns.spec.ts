// Phase 13 voice campaigns (the campaign dialer: "campaign dialer with per-tenant concurrency, 9–21 window, DND/opt-out,
// voicemail → WhatsApp"): a campaign whose channel is `voice` queues one AI call per client in outbound_calls (reason
// CAMPAIGN, source campaign, dedupe campaign:<campaign>:<client>); the worker's voice.dial places them (its own specs).
import { randomInt } from "node:crypto";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";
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
const phone = () => `+1416${String(randomInt(1_000_000, 9_999_999))}`;

async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { lastName: "Test", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
/** A Twilio number of the salon's with an AI agent in this status. */
async function line(s: Salon, status = "live") {
  const [a] = await q("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', $2) RETURNING id", [s.tenantId, status]);
  const [n] = await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id) VALUES ($1, 'twilio', $2, $3) RETURNING id", [s.tenantId, `+1514${String(randomInt(1_000_000, 9_999_999))}`, a.id]);
  return { agentId: a.id as string, numberId: n.id as string };
}
const purpose = { name: "Spring open day", channel: "voice", body: "Invite the client to our spring open day this Saturday, 10 to 4. Offer to book a free consultation." };
async function create(s: Salon, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/campaigns", { token: s.token, body: { ...purpose, ...body } });
  if (r.status !== 201) throw new Error(`campaign: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
const get = (s: Salon, id: string) => call(h, "GET", `/campaigns/${id}`, { token: s.token }).then((r) => r.body);
/** Sending is queued: wait until it has gone out (its calls are left to the dialler). */
async function sent(s: Salon, id: string) {
  for (let i = 0; i < 200; i++) {
    const c = await get(s, id);
    if (c.status === "sent") return c;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`campaign ${id} didn't go out: ${JSON.stringify(await get(s, id))}`);
}
const rows = (tenantId: string) =>
  q("SELECT client_id, reason::text AS reason, source, campaign_id, dedupe_key, status::text AS status, scheduled_at FROM outbound_calls WHERE tenant_id = $1 ORDER BY dedupe_key", [tenantId]);

describe("voice campaigns", () => {
  it("are saved with their purpose (no subject, no template, no {{words}}, at most 1000 characters); another salon's is a 404", async () => {
    const s = await salonIn(h);
    const bad = async (body: Record<string, unknown>, field: string) => {
      const r = await call(h, "POST", "/campaigns", { token: s.token, body: { ...purpose, ...body } });
      expect([field, r.status]).toEqual([field, 400]);
      expect(Object.keys(r.body.error?.fields ?? {})).toContain(field);
    };
    await bad({ body: "x".repeat(1001) }, "body");
    await bad({ body: "Call {{first_name}} about the open day" }, "body");
    await bad({ body: " " }, "body");
    const c = await create(s, { subject: "ignored", body: "x".repeat(1000) });
    expect(c).toEqual(expect.objectContaining({ channel: "voice", subject: null, templateId: null, status: "draft", toEveryone: true }));
    expect(c.stats.calls).toEqual({ queued: 0, answered: 0, voicemail: 0, noAnswer: 0, failed: 0, skipped: 0 });

    const other = await salonIn(h);
    expect((await call(h, "GET", `/campaigns/${c.id}`, { token: other.token })).status).toBe(404);
    expect((await call(h, "POST", `/campaigns/${c.id}/send`, { token: other.token, body: {} })).status).toBe(404);
    expect((await call(h, "GET", `/campaigns/${c.id}/recipients`, { token: other.token })).status).toBe(404);
    expect((await call(h, "PUT", `/campaigns/${c.id}`, { token: other.token, body: purpose })).status).toBe(404);
  });

  it("goes out only from a salon with a Twilio number whose AI agent is live", async () => {
    const s = await salonIn(h);
    await client(s, { firstName: "Asha", phone: phone(), optInMarketing: true });
    const c = await create(s);
    const refused = async () => {
      const r = await call(h, "POST", `/campaigns/${c.id}/send`, { token: s.token, body: {} });
      expect(r.status).toBe(400);
      expect(r.body.error.fields.channel[0]).toBe("AI calls need a Twilio number with a live AI agent first (AI receptionist → Phone numbers)");
      expect((await call(h, "GET", "/campaigns/audience?channel=voice", { token: s.token })).body.connected).toBe(false);
    };
    await refused();
    const { agentId, numberId } = await line(s, "paused");
    await refused();
    await q("UPDATE agents SET status = 'live' WHERE id = $1", [agentId]);
    await q("UPDATE phone_numbers SET status = 'inactive' WHERE id = $1", [numberId]);
    await refused();
    await q("UPDATE phone_numbers SET status = 'active' WHERE id = $1", [numberId]);
    expect((await call(h, "GET", "/campaigns/audience?channel=voice", { token: s.token })).body).toEqual({ total: 1, reachable: 1, consenting: 1, connected: true });
    expect((await call(h, "POST", `/campaigns/${c.id}/send`, { token: s.token, body: {} })).status).toBe(200);
    expect((await sent(s, c.id)).stats.calls.queued).toBe(1);
    // The agent paused before a scheduled one is due: back to draft, nothing queued.
    const later = await create(s, { name: "Later" });
    await call(h, "POST", `/campaigns/${later.id}/send`, { token: s.token, body: { at: new Date(Date.now() + HOUR).toISOString() } });
    await q("UPDATE agents SET status = 'paused' WHERE id = $1", [agentId]);
    await svc.tick(Date.now() + 2 * HOUR);
    expect(await get(s, later.id)).toEqual(expect.objectContaining({ status: "draft", stats: expect.objectContaining({ error: "channel_off" }) }));
    expect((await q("SELECT count(*)::int AS n FROM outbound_calls WHERE campaign_id = $1", [later.id]))[0].n).toBe(0);
  });

  it("queues one AI call per consenting client, skipping no phone, no consent and DND; never twice on a re-run", async () => {
    const s = await salonIn(h);
    await line(s);
    const dndPhone = phone();
    await q("INSERT INTO dnd_registry_cache (e164, is_dnd, checked_at) VALUES ($1, true, now()) ON CONFLICT (e164) DO UPDATE SET is_dnd = true", [dndPhone]);
    try {
      const yes = await client(s, { firstName: "Asha", phone: phone(), optInMarketing: true });
      const implied = await client(s, { firstName: "Ben", phone: phone() });
      await q("UPDATE clients SET last_visit_at = now() - interval '30 days' WHERE id = $1", [implied]);
      // Opted in to texts only: a call needs the general marketing opt-in (or a visit), as the dialler checks it.
      const smsOnly = await client(s, { firstName: "Cara", phone: phone(), optInSms: true });
      const gone = await client(s, { firstName: "Gia", phone: phone(), optInMarketing: true });
      await q("UPDATE clients SET marketing_unsubscribed_at = now(), opt_in_marketing = false WHERE id = $1", [gone]);
      await client(s, { firstName: "Dev", email: "dev@example.test", optInMarketing: true });
      const dnd = await client(s, { firstName: "Eli", phone: dndPhone, optInMarketing: true });

      expect((await call(h, "GET", "/campaigns/audience?channel=voice", { token: s.token })).body).toEqual({ total: 6, reachable: 5, consenting: 2, connected: true });
      const c = await create(s);
      const before = Date.now();
      expect((await call(h, "POST", `/campaigns/${c.id}/send`, { token: s.token, body: {} })).status).toBe(200);
      const done = await sent(s, c.id);
      expect(done.stats).toEqual(expect.objectContaining({ audience: 6, noContact: 1, noConsent: 2, dnd: 1, recipients: 2, queued: 2, sent: 0, failed: 0 }));
      expect(done.stats.calls).toEqual({ queued: 2, answered: 0, voicemail: 0, noAnswer: 0, failed: 0, skipped: 0 });

      const out = await rows(s.tenantId);
      expect(out.map((r) => r.client_id).sort()).toEqual([yes, implied].sort());
      for (const r of out) {
        expect(r).toEqual(expect.objectContaining({ reason: "CAMPAIGN", source: "campaign", campaign_id: c.id, dedupe_key: `campaign:${c.id}:${r.client_id}`, status: "pending" }));
        // Due at once: voice.dial moves it into the salon's calling hours.
        expect(new Date(r.scheduled_at).getTime()).toBeGreaterThanOrEqual(before - 1000);
      }
      expect(out.find((r) => [smsOnly, gone, dnd].includes(r.client_id))).toBeUndefined();
      // No message is sent for it.
      expect((await q("SELECT count(*)::int AS n FROM notification_log WHERE tenant_id = $1 AND event = 'campaign'", [s.tenantId]))[0].n).toBe(0);

      // Sending again is refused; picked up again after a stop, nothing is queued twice.
      expect((await call(h, "POST", `/campaigns/${c.id}/send`, { token: s.token, body: {} })).status).toBe(409);
      await q("UPDATE campaigns SET status = 'sending' WHERE id = $1", [c.id]);
      await svc.tick(Date.now() + 11 * 60_000);
      expect((await get(s, c.id)).status).toBe("sent");
      expect(await rows(s.tenantId)).toHaveLength(2);
      expect((await q("SELECT count(*)::int AS n FROM campaign_recipients WHERE campaign_id = $1", [c.id]))[0].n).toBe(2);
      // A client who later opts in is called on a re-run; the others still once each.
      await q("UPDATE clients SET opt_in_marketing = true WHERE id = $1", [smsOnly]);
      await q("UPDATE campaigns SET status = 'sending' WHERE id = $1", [c.id]);
      await svc.tick(Date.now() + 11 * 60_000);
      expect((await rows(s.tenantId)).map((r) => r.client_id).sort()).toEqual([yes, implied, smsOnly].sort());
    } finally {
      await q("DELETE FROM dnd_registry_cache WHERE e164 = $1", [dndPhone]);
    }
  });

  it("reads its numbers from its calls: queued, answered, voicemail, no answer, failed, skipped; and lists each call", async () => {
    const s = await salonIn(h);
    await line(s);
    const names = ["Ana", "Bo", "Cy", "Di", "Ed", "Flo", "Gus"];
    const ids: Record<string, string> = {};
    for (const n of names) ids[n] = await client(s, { firstName: n, phone: phone(), optInMarketing: true });
    const c = await create(s);
    await call(h, "POST", `/campaigns/${c.id}/send`, { token: s.token, body: {} });
    await sent(s, c.id);
    const set = (n: string, sql: string) => q(`UPDATE outbound_calls SET ${sql} WHERE campaign_id = $1 AND client_id = $2`, [c.id, ids[n]]);
    await set("Ana", "status = 'completed', outcome = 'booked'");
    await set("Bo", "status = 'completed', outcome = 'voicemail', status_reason = 'voicemail: machine_end_beep'");
    await set("Cy", "status = 'failed', status_reason = 'no-answer (attempt 3 of 3)'");
    await set("Di", "status = 'failed', status_reason = 'busy (attempt 3 of 3)'");
    await set("Ed", "status = 'failed', status_reason = 'failed'");
    await set("Flo", "status = 'skipped', status_reason = 'The number is on the do-not-call registry (DND)'");
    // Gus: a no answer being retried is still queued.
    await set("Gus", "status = 'pending', status_reason = 'no-answer', attempts = 1");
    const g = await get(s, c.id);
    expect(g.stats.calls).toEqual({ queued: 1, answered: 1, voicemail: 1, noAnswer: 2, failed: 1, skipped: 1 });
    expect(g.stats).toEqual(expect.objectContaining({ recipients: 7, queued: 1, sent: 2, failed: 3, opened: 0, clicked: 0 }));
    expect((await call(h, "GET", "/campaigns", { token: s.token })).body.data[0].stats.calls).toEqual(g.stats.calls);

    const rec = await call(h, "GET", `/campaigns/${c.id}/recipients?limit=100`, { token: s.token });
    expect(rec.body.total).toBe(7);
    expect(rec.body.data.map((x: { client: { name: string }; status: string; error: string | null }) => [x.client.name, x.status, x.error])).toEqual([
      ["Ana Test", "answered", null],
      ["Bo Test", "voicemail", "voicemail: machine_end_beep"],
      ["Cy Test", "no_answer", "no-answer (attempt 3 of 3)"],
      ["Di Test", "no_answer", "busy (attempt 3 of 3)"],
      ["Ed Test", "failed", "failed"],
      ["Flo Test", "skipped", "The number is on the do-not-call registry (DND)"],
      ["Gus Test", "queued", null],
    ]);
    expect(rec.body.data[0].recipient).toMatch(/^\+1416/);
  });

  it("review item 1: deleting it cancels its calls not yet dialled; Stop calls cancels them and keeps the campaign", async () => {
    const s = await salonIn(h);
    await line(s);
    const ids: string[] = [];
    for (const n of ["Ana", "Bo", "Cy"]) ids.push(await client(s, { firstName: n, phone: phone(), optInMarketing: true }));
    const status = (id: string) => q("SELECT status::text AS status, status_reason FROM outbound_calls WHERE campaign_id = $1 ORDER BY dedupe_key", [id]);

    // Stop: a draft has no calls (409), a text campaign has none either (400), another salon's is a 404.
    const c = await create(s);
    const stop = (id: string, token = s.token) => call(h, "POST", `/campaigns/${id}/stop`, { token });
    expect([(await stop(c.id)).status, (await stop(c.id)).body.error?.code]).toEqual([409, "CAMPAIGN_NOT_SENT"]);
    const sms = await call(h, "POST", "/campaigns", { token: s.token, body: { name: "Texts", channel: "sms", body: "Hi {{first_name}}" } });
    expect((await stop(sms.body.id)).status).toBe(400);
    await call(h, "POST", `/campaigns/${c.id}/send`, { token: s.token, body: {} });
    await sent(s, c.id);
    expect((await stop(c.id, (await salonIn(h)).token)).status).toBe(404);
    // One is being dialled (it finishes); one scheduled for later; one pending.
    await q("UPDATE outbound_calls SET status = 'dialing' WHERE campaign_id = $1 AND client_id = $2", [c.id, ids[0]]);
    await q("UPDATE outbound_calls SET status = 'scheduled', scheduled_at = now() + interval '1 day' WHERE campaign_id = $1 AND client_id = $2", [c.id, ids[1]]);
    expect((await get(s, c.id)).stats.callProgress).toEqual({ toCall: 2, inProgress: 1, cancelled: 0 });
    const r = await stop(c.id);
    expect(r.status).toBe(200);
    expect(r.body).toEqual(expect.objectContaining({ id: c.id, status: "sent", stopped: 2 }));
    expect(r.body.stats.callProgress).toEqual({ toCall: 0, inProgress: 1, cancelled: 2 });
    // The cancelled ones count as failed in the six buckets (they still add up), with their reason on the list.
    expect(r.body.stats.calls).toEqual({ queued: 1, answered: 0, voicemail: 0, noAnswer: 0, failed: 2, skipped: 0 });
    expect((await status(c.id)).map((x) => x.status).sort()).toEqual(["cancelled", "cancelled", "dialing"]);
    expect((await status(c.id)).filter((x) => x.status === "cancelled").map((x) => x.status_reason)).toEqual(["campaign stopped", "campaign stopped"]);
    const rec = await call(h, "GET", `/campaigns/${c.id}/recipients?limit=100`, { token: s.token });
    expect(rec.body.data.map((x: { status: string; error: string | null }) => [x.status, x.error])).toEqual([
      ["queued", null],
      ["failed", "campaign stopped"],
      ["failed", "campaign stopped"],
    ]);
    expect((await q("SELECT action FROM audit_logs WHERE entity_id = $1 AND action = 'campaign.stop'", [c.id])).length).toBe(1);
    // Nothing left to stop: 200, none.
    expect((await stop(c.id)).body.stopped).toBe(0);

    // Delete: the calls not yet dialled are cancelled in the same step ("campaign deleted"); one being dialled finishes.
    const d = await create(s, { name: "Other day" });
    await call(h, "POST", `/campaigns/${d.id}/send`, { token: s.token, body: {} });
    await sent(s, d.id);
    await q("UPDATE outbound_calls SET status = 'in_progress' WHERE campaign_id = $1 AND client_id = $2", [d.id, ids[2]]);
    expect((await call(h, "DELETE", `/campaigns/${d.id}`, { token: s.token })).status).toBe(200);
    const after = await status(d.id);
    expect(after.map((x) => x.status).sort()).toEqual(["cancelled", "cancelled", "in_progress"]);
    expect(after.filter((x) => x.status === "cancelled").every((x) => x.status_reason === "campaign deleted")).toBe(true);
  });

  it("review item 5 / coordinator point 1: a Canadian salon calls only clients who opted in (a past visit isn't enough), as the dialler does", async () => {
    const s = await salonIn(h);
    await line(s);
    await q("UPDATE tenants SET country = 'CA' WHERE id = $1", [s.tenantId]);
    const yes = await client(s, { firstName: "Asha", phone: phone(), optInMarketing: true });
    const implied = await client(s, { firstName: "Ben", phone: phone() });
    await q("UPDATE clients SET last_visit_at = now() - interval '30 days' WHERE id = $1", [implied]);
    expect((await call(h, "GET", "/campaigns/audience?channel=voice", { token: s.token })).body).toEqual({ total: 2, reachable: 2, consenting: 1, connected: true });
    const c = await create(s);
    await call(h, "POST", `/campaigns/${c.id}/send`, { token: s.token, body: {} });
    expect((await sent(s, c.id)).stats).toEqual(expect.objectContaining({ audience: 2, noConsent: 1, queued: 1 }));
    expect((await rows(s.tenantId)).map((r) => r.client_id)).toEqual([yes]);
  });

  it("review item 8: a client queued in an earlier run isn't counted again as no consent; the list shows the number dialled", async () => {
    const s = await salonIn(h);
    await line(s);
    const a = await client(s, { firstName: "Ana", phone: phone(), optInMarketing: true });
    await client(s, { firstName: "Bo", phone: phone() });
    const c = await create(s);
    await call(h, "POST", `/campaigns/${c.id}/send`, { token: s.token, body: {} });
    expect((await sent(s, c.id)).stats).toEqual(expect.objectContaining({ audience: 2, noConsent: 1, queued: 1 }));
    // Ana unsubscribes after her call was queued; a re-run still counts her as queued (once), not as no consent.
    await q("UPDATE clients SET opt_in_marketing = false, marketing_unsubscribed_at = now() WHERE id = $1", [a]);
    await q("UPDATE campaigns SET status = 'sending' WHERE id = $1", [c.id]);
    await svc.tick(Date.now() + 11 * 60_000);
    expect((await get(s, c.id)).stats).toEqual(expect.objectContaining({ audience: 2, noConsent: 1, queued: 1 }));
    expect(await rows(s.tenantId)).toHaveLength(1);
    // The call was placed to another number than the client's today: the list shows the one dialled.
    const [k] = await q("INSERT INTO calls (tenant_id, client_id, direction, from_e164, to_e164, provider, status, started_at) VALUES ($1, $2, 'outbound', '+15140000000', '+14165550123', 'twilio', 'completed', now()) RETURNING id", [s.tenantId, a]);
    await q("UPDATE outbound_calls SET call_id = $1, status = 'completed', outcome = 'booked' WHERE campaign_id = $2", [k.id, c.id]);
    const rec = await call(h, "GET", `/campaigns/${c.id}/recipients?limit=100`, { token: s.token });
    expect(rec.body.data.map((x: { recipient: string; status: string }) => [x.recipient, x.status])).toEqual([["+14165550123", "answered"]]);
  });
});
