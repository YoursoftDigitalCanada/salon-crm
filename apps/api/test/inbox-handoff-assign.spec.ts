// Phase 17 (PLAN.md §13 acceptance #16): when a WhatsApp client asks for a person ("talk to human" to the AI, or
// "Talk to us" from the menu), the chat is assigned so somebody owns it: to the salon's owner (there is no "default
// Inbox assignee" setting yet; to be confirmed), who is told by a bell notice. A chat someone already has stays theirs.
// AI_MODE=fake plays OpenAI (scripted per salon), CHANNELS_MODE=fake plays Meta, as in whatsapp-ai.spec.ts.
import { createHmac } from "node:crypto";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, joinAs, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9195${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Conv = { id: string; botPausedUntil: string | null; assignee: { id: string; name: string } | null };

async function waSalon(): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  expect((await call(h, "PUT", "/whatsapp/ai", { token: s.token, body: { enabled: true } })).status).toBe(200);
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
async function write(s: WaSalon, mobile: string, message: Record<string, unknown>) {
  const value = { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, contacts: [{ profile: { name: "Ravi" }, wa_id: mobile.slice(1) }], messages: [{ from: mobile.slice(1), id: `wamid.ho.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] };
  const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value }] }] });
  const r = await h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
  expect(r.statusCode).toBe(200);
}
const text = (body: string) => ({ type: "text", text: { body } });
const script = async (s: Salon, answers: unknown[]) => expect((await call(h, "POST", "/dev/ai/script", { body: { tenantId: s.tenantId, answers } })).status).toBe(200);
const conv = async (s: Salon) => (await call(h, "GET", "/inbox?channel=whatsapp&status=all", { token: s.token })).body.data[0] as Conv | undefined;
async function paused(s: Salon) {
  for (let i = 0; i < 200; i++) {
    const c = await conv(s);
    // Read again once the pause shows: the list reads chats and pauses in two statements, so the first read can catch
    // the hand-off's commit in between.
    if (c?.botPausedUntil) return (await conv(s))!;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the bot never paused");
}
const me = async (token: string) => (await call(h, "GET", "/me", { token })).body as { user: { id: string; name: string } };
const bell = async (token: string) => (await call(h, "GET", "/notifications", { token })).body as { unread: number; data: { type: string; title: string; body: string | null; link: string | null }[] };

describe("talk to a person: the chat is assigned", () => {
  it("the AI's talk_to_human assigns an unassigned chat to the owner, audited, with a bell notice", async () => {
    const s = await waSalon();
    const manager = await joinAs(h, s.token, "manager");
    const owner = (await me(s.token)).user;
    await script(s, [{ calls: [{ name: "talk_to_human", arguments: { reason: "asked for a person" } }] }, { text: "Someone from the salon will reply here soon." }]);
    await write(s, phone(), text("talk to human"));
    const c = await paused(s);
    expect(c.assignee).toEqual({ id: owner.id, name: owner.name });
    const [audit] = await q("SELECT user_id, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'conversation.assign'", [s.tenantId]);
    expect(audit).toEqual({ user_id: null, diff: { assigneeUserId: owner.id, via: "handoff" } });
    const b = await bell(s.token);
    expect(b.data[0]).toMatchObject({ type: "inbox_assigned", title: "Ravi asked for a person", body: "asked for a person", link: "/inbox" });
    // Only the person it went to.
    expect((await bell(manager.token)).data.filter((x) => x.type === "inbox_assigned")).toEqual([]);
  });

  it("\"Talk to us\" from the menu assigns too; a chat someone already has stays theirs", async () => {
    const s = await waSalon();
    const owner = (await me(s.token)).user;
    const mobile = phone();
    await write(s, mobile, { type: "interactive", interactive: { type: "list_reply", list_reply: { id: "menu:human", title: "Talk to us" } } });
    expect((await paused(s)).assignee).toMatchObject({ id: owner.id });

    // Another chat, assigned by hand to the manager before the client asks for a person.
    const t = await waSalon();
    const manager = await joinAs(h, t.token, "manager");
    const managerId = (await me(manager.token)).user.id;
    await script(t, [{ text: "Yes, we do colour." }]);
    const other = phone();
    await write(t, other, text("Do you do colour?"));
    let c: Conv | undefined;
    for (let i = 0; i < 200 && !(c = await conv(t)); i++) await new Promise((r) => setTimeout(r, 50));
    expect((await call(h, "PATCH", `/inbox/${c!.id}`, { token: t.token, body: { assigneeUserId: managerId } })).status).toBe(200);
    await write(t, other, { type: "interactive", interactive: { type: "list_reply", list_reply: { id: "menu:human", title: "Talk to us" } } });
    expect((await paused(t)).assignee).toMatchObject({ id: managerId });
    expect((await bell(t.token)).data.filter((x) => x.type === "inbox_assigned")).toEqual([]);
    expect(await q("SELECT id FROM audit_logs WHERE tenant_id = $1 AND action = 'conversation.assign' AND diff->>'via' = 'handoff'", [t.tenantId])).toEqual([]);
  });
});
