// Phase 17 (PLAN.md §13 acceptance #8, review log #37 had it MOCKED): the owner's low-stock alert by Telegram and by the
// WhatsApp team bot, besides the bell, push and email. Each owner or manager links their own Telegram chat to the salon's
// Telegram bot with a one-time start link (`/start own_<code>`, copied from Pronto's owner-chat link), or their phone to
// the WhatsApp team bot (Phase 11); a low-stock run then writes to each who keeps "Low stock" on. Receptionists and
// stylists never get it; a bare /start or a used code links nobody. CHANNELS_MODE=fake plays Telegram and Meta.
import { createHmac, randomInt } from "node:crypto";
import { salonIn, type Salon } from "./booking-fixtures";
import { call, type Harness, joinAs, openHarness, uniqueEmail, waitForMail } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
type Sent = { provider: string; method: string; account: string; body: Record<string, unknown> };
type TgAlerts = { available: boolean; bot: string | null; linked: { at: string } | null; lowStock: boolean; canLowStock: boolean };
const sent = async (provider: string, account: string) => ((await call(h, "GET", `/dev/channels?provider=${provider}&account=${encodeURIComponent(account)}`)).body as { data: Sent[] }).data;
let n = 0;
const phone = () => `+9196${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
const chat = () => String(randomInt(100_000_000, 999_999_999));
async function until<T>(read: () => Promise<T>, ok: (x: T) => boolean): Promise<T> {
  let x = await read();
  for (let i = 0; i < 100 && !ok(x); i++) {
    await new Promise((r) => setTimeout(r, 50));
    x = await read();
  }
  return x;
}
const settle = () => new Promise((r) => setTimeout(r, 1500));

/** The salon's Telegram bot connected; `say` posts a private message to it as Telegram does (with the salon's secret). */
async function telegram(s: Salon) {
  const bot = String(randomInt(10_000_000, 99_999_999));
  expect((await call(h, "PUT", "/channels/telegram", { token: s.token, body: { channel: "telegram", botToken: `${bot}:AAH4kq2Zx_9fJ-3vYpQrL8sTn0wEbCdUi` } })).status).toBe(200);
  const secret = (await sent("telegram", bot)).find((c) => c.method === "setWebhook")!.body.secret_token as string;
  let update = 0;
  const say = (chatId: string, text: string) =>
    call(h, "POST", `/hooks/telegram/${s.tenantId}`, {
      origin: null,
      headers: { "x-telegram-bot-api-secret-token": secret },
      body: { update_id: ++update, message: { message_id: update, text, chat: { id: Number(chatId), type: "private" }, from: { id: Number(chatId), first_name: "Me" } } },
    });
  /** The bot's messages to one chat, oldest first; waits for the `count`th. */
  const to = (chatId: string, count = 1) =>
    until(
      async () => (await sent("telegram", bot)).filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === chatId).map((c) => String(c.body.text)).reverse(),
      (x) => x.length >= count,
    );
  return { bot, say, to };
}
const tgAlerts = async (token: string) => (await call(h, "GET", "/me/telegram-alerts", { token })).body as TgAlerts;
const tgCode = async (token: string) => {
  const r = await call(h, "POST", "/me/telegram-alerts/code", { token });
  expect(r.status).toBe(200);
  return r.body as { code: string; text: string; link: string; expiresAt: string; bot: string };
};

/** The salon's WhatsApp connected, with these templates approved by Meta (English). */
async function whatsapp(s: Salon, approve: string[]) {
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  for (const event of approve) {
    expect((await call(h, "POST", `/whatsapp/templates/${event}/submit?locale=en`, { token: s.token })).status).toBe(200);
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: su.wabaId, name: `${event}_v1`, language: "en", event: "APPROVED" } })).status).toBe(200);
  }
  const say = (from: string, text: string) => {
    const payload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: su.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: su.phoneNumberId }, contacts: [{ profile: { name: "Me" }, wa_id: from.slice(1) }], messages: [{ from: from.slice(1), id: `wamid.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }] } }] }],
    });
    return h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
  };
  const messages = async (mobile: string) => (await sent("whatsapp", su.phoneNumberId)).filter((c) => c.method === "messages" && c.body.to === mobile.slice(1)).reverse();
  /** Links `mobile` to the member behind `token` ("LINK <code>" from that phone). */
  const link = async (token: string, mobile: string) => {
    const c = (await call(h, "POST", "/me/whatsapp-alerts/code", { token })).body as { text: string };
    expect((await say(mobile, c.text)).statusCode).toBe(200);
    const got = await until(() => messages(mobile), (x) => x.length >= 1);
    expect((got[0]!.body.text as { body: string }).body).toMatch(/^Connected, /);
  };
  return { say, messages, link };
}

async function salon() {
  const email = uniqueEmail("owner");
  const s = await salonIn(h, { timezone: "America/Toronto", email });
  const product = async (name: string, body: Record<string, unknown>) => (await call(h, "POST", "/inventory/products", { token: s.token, body: { name, sellPrice: "20", ...body } })).body as { id: string };
  const move = (body: Record<string, unknown>) => call(h, "POST", "/inventory/movements", { token: s.token, body });
  return { ...s, email, product, move };
}

describe("Telegram alerts: a team member links their own chat", () => {
  it("needs the salon's bot; a one-time start link binds the chat, a bare /start, a wrong or a used code doesn't", async () => {
    const s = await salon();
    expect(await tgAlerts(s.token)).toEqual({ available: false, bot: null, linked: null, lowStock: true, canLowStock: true });
    expect((await call(h, "POST", "/me/telegram-alerts/code", { token: s.token })).body.error.code).toBe("TELEGRAM_NOT_CONNECTED");

    const tg = await telegram(s);
    expect(await tgAlerts(s.token)).toMatchObject({ available: true, bot: `@salon_${tg.bot}_bot`, linked: null });
    const c = await tgCode(s.token);
    expect(c.code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/);
    expect(c.text).toBe(`/start own_${c.code}`);
    expect(c.link).toBe(`https://t.me/salon_${tg.bot}_bot?start=own_${c.code}`);
    expect(Date.parse(c.expiresAt) - Date.now()).toBeGreaterThan(14 * 60_000);
    // Only its hash is kept.
    const [row] = await q("SELECT code_hash FROM team_telegram WHERE tenant_id = $1", [s.tenantId]);
    expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);

    // A bare /start is a client's message: it goes to the Inbox and links nobody.
    const mine = chat();
    expect((await tg.say(mine, "/start")).status).toBe(200);
    expect((await tgAlerts(s.token)).linked).toBeNull();
    const inbox = (await call(h, "GET", "/inbox?channel=telegram&status=all", { token: s.token })).body.data as { externalId?: string }[];
    expect(inbox).toHaveLength(1);
    // A wrong code: the bot says so, nobody is linked, and it isn't a client's message either.
    expect((await tg.say(mine, "/start own_ZZZZZZZZ")).status).toBe(200);
    expect((await tg.to(mine))[0]).toMatch(/^This link isn't valid or has run out\./);
    expect((await tgAlerts(s.token)).linked).toBeNull();
    // The right one (as Telegram sends it from the link).
    expect((await tg.say(mine, `/start own_${c.code}`)).status).toBe(200);
    expect((await tg.to(mine, 2))[1]).toMatch(/^Connected, .*! .+ will send you low-stock alerts here\.$/);
    expect((await tgAlerts(s.token)).linked).not.toBeNull();
    const [audit] = await q("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'team_telegram.link'", [s.tenantId]);
    expect(audit.diff).toEqual({ via: "telegram" });
    // Used once: from another chat it does nothing.
    const other = chat();
    await tg.say(other, c.text);
    expect((await tg.to(other))[0]).toMatch(/^This link isn't valid/);
    expect((await call(h, "GET", "/inbox?channel=telegram&status=all", { token: s.token })).body.data).toHaveLength(1);

    // A code that ran out.
    const manager = await joinAs(h, s.token, "manager");
    const old = await tgCode(manager.token);
    await q("UPDATE team_telegram SET code_expires_at = now() - interval '1 minute' WHERE code_hash IS NOT NULL AND tenant_id = $1", [s.tenantId]);
    await tg.say(other, old.text);
    expect((await tg.to(other, 2))[1]).toMatch(/^This link isn't valid/);
    expect((await tgAlerts(manager.token)).linked).toBeNull();

    // Receptionists can't have low-stock alerts; the owner can turn them off and disconnect.
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await tgAlerts(desk.token)).canLowStock).toBe(false);
    expect((await call(h, "PATCH", "/me/telegram-alerts", { token: s.token, body: { lowStock: false } })).body.lowStock).toBe(false);
    expect((await call(h, "PATCH", "/me/telegram-alerts", { token: s.token, body: { other: true } })).status).toBe(400);
    expect((await call(h, "DELETE", "/me/telegram-alerts", { token: s.token })).body.linked).toBeNull();
  });
});

describe("low-stock alerts by Telegram and WhatsApp", () => {
  it("reach the owners and managers who linked either and keep it on; never a receptionist; bell and email stay", async () => {
    const s = await salon();
    const tg = await telegram(s);
    const wa = await whatsapp(s, ["low_stock"]);
    const manager = await joinAs(h, s.token, "manager");
    const quiet = await joinAs(h, s.token, "manager");
    const desk = await joinAs(h, s.token, "receptionist");

    // The owner on Telegram; one manager on WhatsApp; the other manager on Telegram with low stock off; the desk on Telegram.
    const ownerChat = chat();
    await tg.say(ownerChat, (await tgCode(s.token)).text);
    await tg.to(ownerChat);
    const quietChat = chat();
    await tg.say(quietChat, (await tgCode(quiet.token)).text);
    await tg.to(quietChat);
    expect((await call(h, "PATCH", "/me/telegram-alerts", { token: quiet.token, body: { lowStock: false } })).body.lowStock).toBe(false);
    const deskChat = chat();
    await tg.say(deskChat, (await tgCode(desk.token)).text);
    await tg.to(deskChat);
    const mobile = phone();
    await wa.link(manager.token, mobile);
    expect((await call(h, "GET", "/me/whatsapp-alerts", { token: manager.token })).body).toMatchObject({ lowStock: true });

    const oil = await s.product("Argan oil", { lowStockThreshold: 5, openingStock: "8" });
    await s.move({ productId: oil.id, kind: "use", qty: "4" }); // 4: crossed

    const toOwner = await tg.to(ownerChat, 2);
    expect(toOwner[1]).toMatch(/^Running low at .+: Argan oil \(4 pcs left, .+\)\.$/);
    const toManager = await until(() => wa.messages(mobile), (x) => x.length >= 2);
    expect(toManager[1]!.body).toMatchObject({ type: "template", template: { name: "low_stock_v1", language: { code: "en" } } });
    expect(JSON.stringify(toManager[1]!.body)).toContain("Argan oil (4 pcs left, ");
    const [log] = await q("SELECT channel, status FROM notification_log WHERE tenant_id = $1 AND event = 'low_stock' AND channel = 'telegram'", [s.tenantId]);
    expect(log).toMatchObject({ channel: "telegram" });
    // Bell and email as before.
    await waitForMail(h, s.email, "low_stock");
    await waitForMail(h, manager.email, "low_stock");
    expect((await call(h, "GET", "/notifications", { token: s.token })).body.data[0]).toMatchObject({ type: "low_stock", title: "Argan oil is running low" });

    // Nobody else: the manager who turned it off, the receptionist.
    await settle();
    expect(await tg.to(quietChat)).toHaveLength(1);
    expect(await tg.to(deskChat)).toHaveLength(1);
    expect((await q("SELECT channel, recipient FROM notification_log WHERE tenant_id = $1 AND event = 'low_stock' AND channel IN ('telegram', 'whatsapp')", [s.tenantId])).map((r) => `${r.channel} ${r.recipient}`).sort()).toEqual([`telegram ${ownerChat}`, `whatsapp ${mobile}`]);

    // The WhatsApp toggle: off, and the next run doesn't write there.
    expect((await call(h, "PATCH", "/me/whatsapp-alerts", { token: manager.token, body: { lowStock: false } })).body.lowStock).toBe(false);
    await s.move({ productId: oil.id, kind: "receive", qty: "10" }); // 14
    await s.move({ productId: oil.id, kind: "use", qty: "12" }); // 2: crossed again
    expect(await tg.to(ownerChat, 3)).toHaveLength(3);
    await settle();
    expect(await wa.messages(mobile)).toHaveLength(2);
  });

  it("without the low_stock template approved, WhatsApp is skipped; Telegram still goes", async () => {
    const s = await salon();
    const tg = await telegram(s);
    const wa = await whatsapp(s, []);
    const manager = await joinAs(h, s.token, "manager");
    const mobile = phone();
    await wa.link(manager.token, mobile);
    const ownerChat = chat();
    await tg.say(ownerChat, (await tgCode(s.token)).text);
    await tg.to(ownerChat);

    const oil = await s.product("Shampoo", { lowStockThreshold: 2, openingStock: "3" });
    await s.move({ productId: oil.id, kind: "use", qty: "1" });
    const got = await tg.to(ownerChat, 2);
    expect(got[1]).toMatch(/: Shampoo \(2 pcs left, /);
    await settle();
    expect(await wa.messages(mobile)).toHaveLength(1);
  });
});
