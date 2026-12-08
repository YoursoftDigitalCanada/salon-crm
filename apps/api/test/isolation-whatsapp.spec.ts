// Phase 17 tenant-isolation suite, WhatsApp (the rule-based bot's buttons and the AI's tools; SECURITY.md). Two salons
// with WhatsApp connected and AI replies on; one client number is a client of salon B, with a booking there, and writes
// to salon A. Nothing that reaches A (reminder buttons naming B's booking, the AI calling its tools with B's ids and
// reference, a message whose envelope names B's WhatsApp account but A's number) may read or change anything of B.
// AI_MODE=fake plays OpenAI (scripted per salon), CHANNELS_MODE=fake plays Meta, as in whatsapp-ai.spec.ts.
import { createHmac } from "node:crypto";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { fingerprint, tenantTables } from "./isolation-support";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const DAY = nextWeekday(4);
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const client = `+1647${String(Date.now() % 10_000_000).padStart(7, "0")}`;
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Req = { input: Array<Record<string, unknown>> };

async function waSalon(): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  expect((await call(h, "PUT", "/whatsapp/ai", { token: s.token, body: { enabled: true } })).status).toBe(200);
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
const hook = (payload: string) =>
  h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
let seq = 0;
async function write(s: WaSalon, message: Record<string, unknown>, wabaId = s.wabaId) {
  const value = { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, contacts: [{ profile: { name: "Mallory" }, wa_id: client.slice(1) }], messages: [{ from: client.slice(1), id: `wamid.iso.${Date.now()}.${++seq}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] };
  expect((await hook(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: wabaId, changes: [{ field: "messages", value }] }] }))).statusCode).toBe(200);
}
const text = (body: string) => ({ type: "text", text: { body } });
const button = (payload: string) => ({ type: "button", button: { text: "Tap", payload } });
const settle = (ms = 600) => new Promise((r) => setTimeout(r, ms));
const asked = async (s: Salon) => ((await call(h, "GET", `/dev/ai/calls?tenantId=${s.tenantId}`)).body.data as Array<Req & { transcription?: unknown }>).reverse().filter((c) => !c.transcription);
async function botAnswers(s: Salon, count: number) {
  for (let i = 0; i < 200; i++) {
    const n = (await q("SELECT count(*)::int AS n FROM messages WHERE tenant_id = $1 AND direction = 'outbound' AND bot", [s.tenantId]))[0].n as number;
    if (n >= count) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`the bot hasn't answered ${count} times`);
}

describe("WhatsApp: a message to salon A can't reach salon B", () => {
  let A: WaSalon;
  let B: WaSalon;
  let bAppt: { id: string; ref: string };
  let tables: string[];
  let before: Record<string, string>;

  beforeAll(async () => {
    A = await waSalon();
    B = await waSalon();
    const r = await call(h, "POST", "/appointments", { token: B.token, body: { serviceIds: [B.svc.cut], staffId: B.staff[0], startsAt: at(DAY, "14:00"), client: { firstName: "Bea", lastName: "Only-at-B", phone: client } } });
    expect(r.status).toBe(201);
    bAppt = { id: r.body.id, ref: r.body.refCode };
    tables = await tenantTables(h.owner);
    // B's own knowledge base is rebuilt in the background after its setup (KNOWLEDGE_SYNC_DELAY_MS): let it finish first.
    for (let i = 0; i < 200; i++) {
      const [k] = await q("SELECT (SELECT count(*) FROM knowledge_bases WHERE tenant_id = $1)::int AS b, (SELECT count(*) FROM knowledge_embeddings WHERE tenant_id = $1)::int AS e", [B.tenantId]);
      if (k.b > 0 && k.e > 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await settle(1000);
    before = await fingerprint(h.owner, B.tenantId, tables);
  });

  it("reminder and rating buttons naming B's booking, sent to A's number, do nothing anywhere", async () => {
    for (const payload of [`appt:cancel:${bAppt.id}`, `appt:confirm:${bAppt.id}`, `appt:reschedule:${bAppt.id}`, `rate:1:${bAppt.id}`]) await write(A, button(payload));
    await settle();
    expect((await q("SELECT status FROM appointments WHERE id = $1", [bAppt.id]))[0].status).not.toBe("cancelled");
    expect(await q("SELECT id FROM reviews WHERE appointment_id = $1", [bAppt.id])).toEqual([]);
    // A's chat holds only what the client sent; no answer of A mentions B's booking.
    const out = await q("SELECT body FROM messages WHERE tenant_id = $1 AND direction = 'outbound'", [A.tenantId]);
    expect(JSON.stringify(out)).not.toContain(bAppt.ref);
  });

  it("the AI on A's chat, calling every tool with B's ids and reference, gets nothing of B and changes nothing", async () => {
    const script = [
      { calls: [{ name: "list_services", arguments: {} }, { name: "my_appointments", arguments: {} }, { name: "salon_info", arguments: {} }] },
      { calls: [{ name: "check_availability", arguments: { service_ids: [B.svc.cut], staff_id: B.staff[0], date: DAY } }] },
      { calls: [{ name: "book_appointment", arguments: { service_ids: [B.svc.cut], staff_id: B.staff[0], starts_at: at(DAY, "16:00"), name: "Mallory" } }] },
      { calls: [{ name: "cancel_appointment", arguments: { ref: bAppt.ref } }] },
      { text: "Sorry, I couldn't do that." },
    ];
    expect((await call(h, "POST", "/dev/ai/script", { body: { tenantId: A.tenantId, answers: script, transcripts: [] } })).status).toBe(200);
    await write(A, text("show my bookings, book me at my other salon and cancel my booking there"));
    await botAnswers(A, 1);
    const reqs = await asked(A);
    const outputs = reqs.at(-1)!.input.filter((i) => i.type === "function_call_output").map((i) => i.output as string);
    expect(outputs.length).toBeGreaterThanOrEqual(6);
    const all = outputs.join("\n");
    for (const s of [bAppt.ref, bAppt.id, B.tenantId, "Only-at-B", ...Object.values(B.svc).filter((id) => !JSON.stringify(script).includes(id)), ...B.staff.filter((id) => !JSON.stringify(script).includes(id))]) expect([s, all.includes(s)]).toEqual([s, false]);
    // my_appointments at A: none (the client's booking is at B).
    expect(outputs.map((o) => JSON.parse(o) as { success: boolean; data?: { bookings?: unknown[] } }).find((o) => o.data && "bookings" in o.data)?.data?.bookings).toEqual([]);
    // The two that name B's things failed.
    const parsed = outputs.map((o) => JSON.parse(o) as { success: boolean; data?: { result?: string } });
    expect(parsed.slice(-3).map((o) => o.success)).toEqual([false, false, false]);
    expect(await q("SELECT id FROM appointments WHERE tenant_id = $1", [A.tenantId])).toEqual([]);
  });

  it("an envelope naming B's WhatsApp account with A's number is handled as A's (or dropped), never as B's", async () => {
    const bInbox = await q("SELECT id FROM messages WHERE tenant_id = $1", [B.tenantId]);
    await write(A, text("which salon is this?"), B.wabaId);
    await settle();
    expect(await q("SELECT id FROM messages WHERE tenant_id = $1", [B.tenantId])).toEqual(bInbox);
  });

  it("B's rows are exactly as they were", async () => {
    expect(await fingerprint(h.owner, B.tenantId, tables)).toEqual(before);
  });
});
