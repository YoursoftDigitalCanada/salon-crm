// Phase 13: messages about calls (the voice service's and the worker's `voice-messages` jobs): "sorry we missed your
// call", "we left you a voicemail" and a follow-up after an AI call, to the caller's own number, by WhatsApp to a client
// who said yes to it when the salon's template is approved, else a text; once per dedupe key, through the queue too.
import { VOICE_MESSAGES_QUEUE, type VoiceMessageJob } from "@salon/shared";
import { Queue } from "bullmq";
import { connectionFromUrl } from "../src/infra/queues";
import { EventsService } from "../src/modules/messaging/events.service";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
let events: EventsService;
beforeAll(async () => {
  h = await openHarness();
  events = h.app.get(EventsService);
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+1416${String(Date.now() % 10_000_000).padStart(7, "0").slice(0, 5)}${String(++n % 100).padStart(2, "0")}`;
const log = (s: Salon) => q("SELECT event, channel, recipient, body, client_id, dedupe_key FROM notification_log WHERE tenant_id = $1 AND event IN ('missed_call', 'call_voicemail', 'call_follow_up') ORDER BY created_at", [s.tenantId]);
const job = (s: Salon, over: Partial<VoiceMessageJob>): VoiceMessageJob => ({ tenantId: s.tenantId, kind: "missed_call", phone: phone(), clientId: null, callId: null, dedupeKey: `missed_call:${Date.now()}-${++n}`, ...over });

describe("messages about calls", () => {
  it("texts a stranger 'sorry we missed your call', once per dedupe key", async () => {
    const s = await salonIn(h);
    const j = job(s, {});
    expect(await events.callMessage(j)).toEqual({ sent: true, channel: "sms" });
    expect(await events.callMessage(j)).toEqual({ sent: true, channel: "sms" });
    const [name] = await q("SELECT name FROM tenants WHERE id = $1", [s.tenantId]);
    expect(await log(s)).toEqual([{ event: "missed_call", channel: "sms", recipient: j.phone, body: `Hello from ${name.name}! Sorry we missed your call. We will get back to you shortly.`, client_id: null, dedupe_key: `${j.dedupeKey}:sms` }]);
  });

  it("names the client and uses their language for the voicemail and follow-up messages", async () => {
    const s = await salonIn(h);
    const mobile = phone();
    const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Zoe", phone: mobile, locale: "fr" } });
    expect(c.status).toBe(201);
    await events.callMessage(job(s, { kind: "call_voicemail", phone: mobile, clientId: c.body.id, dedupeKey: "call_voicemail:o1" }));
    await events.callMessage(job(s, { kind: "call_follow_up", phone: mobile, clientId: c.body.id, dedupeKey: "call_follow_up:c1" }));
    const rows = await log(s);
    expect(rows.map((r) => [r.event, r.channel, r.client_id])).toEqual([
      ["call_voicemail", "sms", c.body.id],
      ["call_follow_up", "sms", c.body.id],
    ]);
    expect(rows[0]!.body).toMatch(/^Bonjour de la part de .+ ! Nous venons d'essayer de vous appeler/);
  });

  it("uses WhatsApp for a client who said yes to it once the salon's template is approved", async () => {
    const s = await salonIn(h);
    const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
    expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
    expect((await call(h, "POST", "/whatsapp/templates/call_voicemail/submit?locale=en", { token: s.token })).status).toBe(200);
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: su.wabaId, name: "call_voicemail_v1", language: "en", event: "APPROVED" } })).status).toBe(200);
    const mobile = phone();
    const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Ana", phone: mobile, optInWhatsapp: true } });
    expect(await events.callMessage(job(s, { kind: "call_voicemail", phone: mobile, clientId: c.body.id, dedupeKey: "call_voicemail:o2" }))).toEqual({ sent: true, channel: "whatsapp" });
    const [row] = await q("SELECT channel, recipient, payload->>'template' AS template FROM notification_log WHERE tenant_id = $1 AND event = 'call_voicemail'", [s.tenantId]);
    expect(row).toEqual({ channel: "whatsapp", recipient: mobile, template: "call_voicemail_v1" });
  });

  it("refuses a bad job, another salon's client, and a salon that doesn't send messages", async () => {
    const s = await salonIn(h);
    const other = await salonIn(h);
    expect(await events.callMessage({ ...job(s, {}), kind: "nope" as never })).toMatchObject({ sent: false });
    expect(await events.callMessage(job(s, { phone: "0123" }))).toMatchObject({ sent: false });
    // Another salon's client id: not found here (RLS), so the message names no one.
    const mobile = phone();
    const theirs = await call(h, "POST", "/clients", { token: other.token, body: { firstName: "Other", phone: mobile } });
    await events.callMessage(job(s, { phone: mobile, clientId: theirs.body.id, dedupeKey: "missed_call:x" }));
    expect((await log(s)).map((r) => r.client_id)).toEqual([null]);
    expect(await log(other)).toEqual([]);
    await q("UPDATE tenants SET status = 'suspended' WHERE id = $1", [s.tenantId]);
    expect(await events.callMessage(job(s, {}))).toMatchObject({ sent: false, reason: expect.stringContaining("doesn't send messages") });
  });

  it("takes jobs from the voice-messages queue (as the voice service and the worker add them)", async () => {
    const s = await salonIn(h);
    const queue = new Queue<VoiceMessageJob>(VOICE_MESSAGES_QUEUE, { connection: connectionFromUrl(h.env.REDIS_URL), prefix: h.env.QUEUE_PREFIX });
    try {
      const j = job(s, { dedupeKey: "missed_call:queued" });
      await queue.add("message", j, { jobId: `msg-${s.tenantId}-missed_call_queued` });
      for (let i = 0; i < 50 && (await log(s)).length === 0; i++) await new Promise((r) => setTimeout(r, 100));
      expect(await log(s)).toEqual([expect.objectContaining({ event: "missed_call", recipient: j.phone })]);
    } finally {
      await queue.close();
    }
  });
});

describe("missed-call message limits (Phase 13 review items 6 and 11)", () => {
  it("once per number per 30 minutes (a retry of the same job still goes); other numbers aren't held up", async () => {
    const s = await salonIn(h);
    const mobile = phone();
    const first = job(s, { phone: mobile });
    expect(await events.callMessage(first)).toEqual({ sent: true, channel: "sms" });
    expect(await events.callMessage(first)).toEqual({ sent: true, channel: "sms" });
    expect(await events.callMessage(job(s, { phone: mobile }))).toEqual({ sent: false, channel: null, reason: "A missed-call message went to this number in the last 30 minutes" });
    // Not the other kinds.
    expect(await events.callMessage(job(s, { phone: mobile, kind: "call_voicemail", dedupeKey: `call_voicemail:${Date.now()}` }))).toMatchObject({ sent: true });
    expect(await events.callMessage(job(s, {}))).toMatchObject({ sent: true });
    // 31 minutes on, it goes again.
    await q("UPDATE notification_log SET created_at = created_at - interval '31 minutes' WHERE tenant_id = $1", [s.tenantId]);
    expect(await events.callMessage(job(s, { phone: mobile }))).toMatchObject({ sent: true });
  });

  it("at most 50 an hour per salon", async () => {
    const s = await salonIn(h);
    await q(
      `INSERT INTO notification_log (tenant_id, event, channel, recipient, dedupe_key, body, status, created_at)
       SELECT $1, 'missed_call', 'sms', '+1416555' || lpad(g::text, 4, '0'), 'seed-missed:' || g, 'x', 'queued', now() - interval '50 minutes'
         FROM generate_series(1, 50) g`,
      [s.tenantId],
    );
    expect(await events.callMessage(job(s, {}))).toEqual({ sent: false, channel: null, reason: "The salon sent 50 missed-call messages in the last hour" });
    await q("UPDATE notification_log SET created_at = now() - interval '61 minutes' WHERE tenant_id = $1 AND dedupe_key = 'seed-missed:1'", [s.tenantId]);
    expect(await events.callMessage(job(s, {}))).toMatchObject({ sent: true });
  });
});
