// Phase 11: WhatsApp in the Inbox (PLAN.md §2I "human handoff in Inbox", review log #59). What a client writes to the
// salon's WhatsApp number lands in the Inbox, by their number or, when they hide it behind a username, Meta's user id;
// the team answers within Meta's 24 hours, and the reply shows Meta's ticks. Photos, voice notes and places show what
// they are. STOP on WhatsApp unsubscribes, START opts back in. CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9196${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
type Sent = { method: string; account: string; body: Record<string, unknown> };
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Conv = { id: string; channel: string; address: string; name: string; client: { id: string } | null; unread: number; replyUntil: string | null; last: { body: string | null } | null };
type Msg = { id: string; direction: string; type: string; body: string | null; status: string; attachments: Record<string, unknown>[] };

async function waSalon(): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
const hook = (payload: string) =>
  h.app.inject({
    method: "POST",
    url: "/api/v1/hooks/whatsapp",
    headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` },
    payload,
  });
const wrap = (s: WaSalon, value: Record<string, unknown>) =>
  JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, ...value } }] }] });
/** A message from a client, as Meta sends it: by number, or only by user id when they hide it. */
async function write(s: WaSalon, who: { phone?: string; userId?: string; name?: string }, message: Record<string, unknown>, id = `wamid.${Math.random()}`, at = Date.now()) {
  const contact = { profile: { name: who.name ?? "Maya" }, ...(who.phone ? { wa_id: who.phone.slice(1) } : {}), ...(who.userId ? { user_id: who.userId } : {}) };
  const r = await hook(wrap(s, { contacts: [contact], messages: [{ ...(who.phone ? { from: who.phone.slice(1) } : {}), ...(who.userId ? { from_user_id: who.userId } : {}), id, timestamp: String(Math.floor(at / 1000)), ...message }] }));
  expect(r.statusCode).toBe(200);
  return id;
}
const text = (body: string) => ({ type: "text", text: { body } });
const list = async (s: Salon) => (await call(h, "GET", "/inbox?channel=whatsapp&status=all", { token: s.token })).body.data as Conv[];
const msgs = async (s: Salon, id: string) => (await call(h, "GET", `/inbox/${id}/messages`, { token: s.token })).body.data as Msg[];
const sent = async (s: WaSalon) => ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data.filter((c) => c.method === "messages").reverse();
async function settledReply(s: Salon, conv: string) {
  for (let i = 0; i < 100; i++) {
    const m = (await msgs(s, conv)).filter((x) => x.direction === "outbound");
    if (m.length && m.every((x) => x.status !== "queued")) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("reply still queued");
}
const status = (s: WaSalon, wamid: string, st: string) =>
  hook(wrap(s, { statuses: [{ id: wamid, status: st, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: "1" }] }));

describe("WhatsApp in the Inbox", () => {
  it("a client's message opens a conversation linked by their number; the reply goes back and shows Meta's ticks", async () => {
    const s = await waSalon();
    const mobile = phone();
    const client = (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", phone: mobile } })).body.id as string;
    const wamid = await write(s, { phone: mobile }, text("Hi, can I come at 4 today?"));
    await write(s, { phone: mobile }, text("Hi, can I come at 4 today?"), wamid); // Meta sends it again: kept once
    const [c, ...more] = await list(s);
    expect(more).toEqual([]);
    expect(c).toMatchObject({ channel: "whatsapp", address: mobile, name: "Maya Patel", client: { id: client }, unread: 1, last: { body: "Hi, can I come at 4 today?" } });
    expect(Date.parse(c!.replyUntil!)).toBeGreaterThan(Date.now() + 23.9 * 3_600_000);
    expect(await msgs(s, c!.id)).toEqual([expect.objectContaining({ direction: "inbound", type: "text", body: "Hi, can I come at 4 today?", status: "received", attachments: [] })]);

    const r = await call(h, "POST", `/inbox/${c!.id}/messages`, { token: s.token, body: { body: "Yes, 4pm with Asha works." } });
    expect(r.status).toBe(201);
    const [reply] = await settledReply(s, c!.id);
    expect(reply).toMatchObject({ body: "Yes, 4pm with Asha works.", status: "sent" });
    const out = (await sent(s)).at(-1)!;
    expect(out.body).toMatchObject({ to: mobile.slice(1), type: "text", text: { body: "Yes, 4pm with Asha works." } });
    const providerId = (await q("SELECT provider_message_id FROM messages WHERE id = $1", [reply!.id]))[0]!.provider_message_id as string;
    expect((await status(s, providerId, "read")).statusCode).toBe(200);
    expect((await status(s, providerId, "delivered")).statusCode).toBe(200); // late: never backwards
    expect((await msgs(s, c!.id)).find((m) => m.id === reply!.id)).toMatchObject({ status: "read" });
  });

  it("a client who hides their number is known by Meta's user id, and answered by it", async () => {
    const s = await waSalon();
    const userId = `CA.${Date.now()}${n++}`;
    await write(s, { userId, name: "Sam" }, text("Do you do beard trims?"));
    const [c] = await list(s);
    expect(c).toMatchObject({ address: userId, name: "Sam", client: null });
    expect((await call(h, "POST", `/inbox/${c!.id}/messages`, { token: s.token, body: { body: "We do!" } })).status).toBe(201);
    await settledReply(s, c!.id);
    const out = (await sent(s)).at(-1)!;
    expect(out.body).toMatchObject({ recipient: userId, type: "text" });
    expect(out.body).not.toHaveProperty("to");
  });

  it("photos, voice notes, files and places show what they are; reactions and our own buttons stay out", async () => {
    const s = await waSalon();
    const mobile = phone();
    // Meta's timestamps are in seconds: one second apart, so they keep their order.
    const items = [
      { type: "image", image: { caption: "This colour please", mime_type: "image/jpeg", id: "111" } },
      { type: "audio", audio: { mime_type: "audio/ogg; codecs=opus", id: "222", voice: true } },
      { type: "document", document: { filename: "referral.pdf", mime_type: "application/pdf", id: "333" } },
      { type: "location", location: { latitude: 43.65, longitude: -79.38, name: "Union Station" } },
      { type: "reaction", reaction: { message_id: "wamid.x", emoji: "👍" } },
      { type: "button", button: { text: "Confirm", payload: "appt:confirm:00000000-0000-4000-8000-000000000000" } },
    ];
    for (const [i, m] of items.entries()) await write(s, { phone: mobile }, m, undefined, Date.now() - (10 - i) * 1000);
    const [c] = await list(s);
    const m = await msgs(s, c!.id);
    expect(m.map((x) => [x.type, x.body, x.attachments])).toEqual([
      ["image", "This colour please", [{ kind: "image", mediaId: "111", mimeType: "image/jpeg", filename: null }]],
      ["audio", null, [{ kind: "voice", mediaId: "222", mimeType: "audio/ogg; codecs=opus", filename: null }]],
      ["document", null, [{ kind: "document", mediaId: "333", mimeType: "application/pdf", filename: "referral.pdf" }]],
      ["location", "Union Station", [{ kind: "location" }]],
    ]);
  });

  it("after 24 hours a free reply is refused (Meta's window); a new message opens it again", async () => {
    const s = await waSalon();
    const mobile = phone();
    await write(s, { phone: mobile }, text("Thanks!"), undefined, Date.now() - 25 * 3_600_000);
    const [c] = await list(s);
    expect(Date.parse(c!.replyUntil!)).toBeLessThan(Date.now());
    const r = await call(h, "POST", `/inbox/${c!.id}/messages`, { token: s.token, body: { body: "You're welcome" } });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: "WHATSAPP_WINDOW_CLOSED", fields: { body: ["WhatsApp takes a free reply only within 24 hours of the client's last message"] } });
    expect(await msgs(s, c!.id)).toHaveLength(1);
    await write(s, { phone: mobile }, text("One more thing"));
    expect((await call(h, "POST", `/inbox/${c!.id}/messages`, { token: s.token, body: { body: "Sure" } })).status).toBe(201);
    // WhatsApp can't be started from a profile: it starts when the client writes.
    const other = (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Ana", phone: phone(), optInWhatsapp: true } })).body.id as string;
    expect((await call(h, "POST", "/inbox", { token: s.token, body: { clientId: other, channel: "whatsapp" } })).status).toBe(400);
  });

  it("STOP on WhatsApp unsubscribes and is answered; START opts back in to WhatsApp", async () => {
    const s = await waSalon();
    const mobile = phone();
    const client = (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", phone: mobile, optInWhatsapp: true, optInMarketing: true } })).body.id as string;
    await write(s, { phone: mobile }, text("STOP"));
    const opt = async () => (await q("SELECT opt_in_marketing, opt_in_whatsapp FROM clients WHERE id = $1", [client]))[0];
    expect(await opt()).toEqual({ opt_in_marketing: false, opt_in_whatsapp: false });
    const [c] = await list(s);
    const [answer] = await settledReply(s, c!.id);
    expect(answer!.body).toContain("Send START to get them again");
    await write(s, { phone: mobile }, text("start"));
    expect(await opt()).toEqual({ opt_in_marketing: true, opt_in_whatsapp: true });
    const audit = await q("SELECT action, diff FROM audit_logs WHERE entity_id = $1 AND action IN ('client.unsubscribe', 'client.opt_in') ORDER BY created_at", [client]);
    expect(audit.map((a) => [a.action, (a.diff as { channel: string }).channel])).toEqual([["client.unsubscribe", "whatsapp"], ["client.opt_in", "whatsapp"]]);
  });

  it("WhatsApp disconnected: the reply is refused; another salon's number doesn't reach this Inbox", async () => {
    const s = await waSalon();
    const other = await waSalon();
    const mobile = phone();
    await write(s, { phone: mobile }, text("Hello, are you open on Sunday?"));
    expect(await list(other)).toEqual([]);
    const [c] = await list(s);
    expect((await call(h, "DELETE", "/whatsapp/account", { token: s.token })).status).toBeLessThan(300);
    const r = await call(h, "POST", `/inbox/${c!.id}/messages`, { token: s.token, body: { body: "Hi" } });
    expect(r.status).toBe(400);
    expect(r.body.error.fields).toEqual({ body: ["WhatsApp isn't connected (Settings → Channels)"] });
  });
});
