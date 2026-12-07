// Phase 11: the WhatsApp assistant and booking Flow (PLAN.md §2I "Book via WhatsApp, structured", review log #60).
// "Hi" gets the salon's menu; its rows answer with prices, the address, the client's bookings, or hand over to the
// team (Inbox). Book opens the salon's booking Flow, whose screens ask our encrypted endpoint for live services, staff
// and times and then book under the booking page's rules. CHANNELS_MODE=fake plays Meta, and POST /dev/whatsapp/flow
// plays the WhatsApp app (seals each request with the salon's uploaded public key and signs it as Meta does).
import { createHmac } from "node:crypto";
import { waFlowClient, waFlowKeyPair } from "@salon/whatsapp";
import { nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9197${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
type Sent = { method: string; account: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- Meta request bodies are checked field by field
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };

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
async function write(s: WaSalon, who: { phone?: string; userId?: string; name?: string }, message: Record<string, unknown>) {
  const id = `wamid.${Math.random()}`;
  const contact = { profile: { name: who.name ?? "Maya" }, ...(who.phone ? { wa_id: who.phone.slice(1) } : {}), ...(who.userId ? { user_id: who.userId } : {}) };
  const value = {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId },
    contacts: [contact],
    messages: [{ ...(who.phone ? { from: who.phone.slice(1) } : {}), ...(who.userId ? { from_user_id: who.userId } : {}), id, timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
  };
  const r = await hook(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value }] }] }));
  expect(r.statusCode).toBe(200);
  return id;
}
const text = (body: string) => ({ type: "text", text: { body } });
const tap = (id: string, title = "x") => ({ type: "interactive", interactive: { type: "list_reply", list_reply: { id, title } } });
const sentTo = async (s: WaSalon, to: string) =>
  ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data
    .filter((c) => c.method === "messages" && (c.body.to === to.replace(/^\+/, "") || c.body.recipient === to))
    .reverse();
/** The salon's messages to this client, once there are `count` of them. */
async function answers(s: WaSalon, to: string, count: number) {
  for (let i = 0; i < 100; i++) {
    const m = await sentTo(s, to);
    if (m.length >= count) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`expected ${count} WhatsApp answers to ${to}, got ${(await sentTo(s, to)).length}`);
}
const inbox = async (s: Salon) => (await call(h, "GET", "/inbox?channel=whatsapp&status=all", { token: s.token })).body.data as { address: string }[];
const app = (s: WaSalon, body: Record<string, unknown>) => call(h, "POST", "/dev/whatsapp/flow", { origin: null, body: { phoneNumberId: s.phoneNumberId, ...body } });

describe("WhatsApp assistant: the menu", () => {
  it('"Hi" gets the list menu; its rows answer prices, the address and bookings, and none of it lands in the Inbox', async () => {
    const s = await waSalon();
    const mobile = phone();
    await write(s, { phone: mobile }, text("Hi!"));
    const [menu] = await answers(s, mobile, 1);
    expect(menu!.body).toMatchObject({ type: "interactive", interactive: { type: "list", action: { button: "Menu" } } });
    const rows = (menu!.body.interactive.action.sections[0].rows as { id: string; title: string }[]).map((r) => r.id);
    expect(rows).toEqual(["menu:book", "menu:bookings", "menu:prices", "menu:location", "menu:human"]);

    await write(s, { phone: mobile }, tap("menu:prices", "Prices"));
    const prices = (await answers(s, mobile, 2))[1]!.body.text.body as string;
    expect(prices).toMatch(/Cut: .*500/);
    expect(prices).toMatch(/Colour: .*2,?000/);
    expect(prices).toMatch(/\/book|http/);

    await write(s, { phone: mobile }, tap("menu:bookings", "My bookings"));
    expect((await answers(s, mobile, 3))[2]!.body.text.body).toMatch(/no upcoming bookings/);

    // No address yet: the salon's page; with one, the address and a map link.
    await write(s, { phone: mobile }, tap("menu:location", "Location"));
    expect((await answers(s, mobile, 4))[3]!.body.text.body).toMatch(/^Salon[^:]*: http\S+$/);
    await q("UPDATE branches SET address = '12 King St W', city = 'Toronto' WHERE tenant_id = $1", [s.tenantId]);
    await write(s, { phone: mobile }, tap("menu:location", "Location"));
    expect((await answers(s, mobile, 5))[4]!.body.text.body).toMatch(/: 12 King St W, Toronto\nhttps:\/\/maps\.google\.com\/\?q=12%20King/);
    // Book with no Flow set up: the booking page.
    await write(s, { phone: mobile }, tap("menu:book", "Book"));
    expect((await answers(s, mobile, 6))[5]!.body.text.body).toMatch(/^Book your visit here: http/);
    expect(await inbox(s)).toEqual([]);
  });

  it('"Talk to us" answers and hands over to the team in the Inbox; a longer message goes straight to the Inbox', async () => {
    const s = await waSalon();
    const mobile = phone();
    await write(s, { phone: mobile }, tap("menu:human", "Talk to us"));
    expect((await answers(s, mobile, 1))[0]!.body.text.body).toMatch(/will answer you here soon/);
    await write(s, { phone: mobile }, text("Hi, can I come at 4 today?"));
    expect((await inbox(s)).map((c) => c.address)).toEqual([mobile]);
    expect(await sentTo(s, mobile)).toHaveLength(1);
  });

  it("My bookings lists the client's upcoming visits with a change-or-cancel link each", async () => {
    const s = await waSalon();
    const mobile = phone();
    const client = (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", phone: mobile } })).body.id as string;
    const day = nextWeekday(3);
    const r = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: `${day}T05:30:00.000Z`, clientId: client } });
    expect(r.status).toBe(201);
    await write(s, { phone: mobile }, tap("menu:bookings", "My bookings"));
    const body = (await answers(s, mobile, 1))[0]!.body.text.body as string;
    expect(body).toMatch(/Your upcoming bookings/);
    expect(body).toMatch(/11:00.*Cut\. Change or cancel: http\S+\/manage\/\S+\?token=wa_/);
  });
});

describe("WhatsApp booking Flow", () => {
  it("set up by the owner: key uploaded, Flow created with our endpoint and published", async () => {
    const s = await waSalon();
    expect((await call(h, "GET", "/whatsapp/flows/booking", { token: s.token })).body).toMatchObject({ status: "none" });
    const r = await call(h, "POST", "/whatsapp/flows/booking", { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "published", flowId: expect.stringMatching(/^\d+$/), errors: [] });
    const calls = ((await call(h, "GET", `/dev/channels?provider=whatsapp`)).body as { data: Sent[] }).data;
    expect(calls.find((c) => c.method === "flows" && c.account === s.wabaId)!.body).toMatchObject({ categories: ["APPOINTMENT_BOOKING"], endpoint_uri: expect.stringMatching(new RegExp(`/api/v1/hooks/whatsapp/flow/${s.tenantId}$`)), publish: true });
    expect(calls.some((c) => c.method === "whatsapp_business_encryption" && c.account === s.phoneNumberId)).toBe(true);
    // The private key is kept encrypted, never as PEM.
    const [row] = await q("SELECT flow_key_enc FROM wa_accounts WHERE tenant_id = $1 AND deleted_at IS NULL", [s.tenantId]);
    expect(row.flow_key_enc).toBeTruthy();
    expect(row.flow_key_enc).not.toMatch(/PRIVATE KEY/);
    expect((await q("SELECT action FROM audit_logs WHERE tenant_id = $1 AND action = 'whatsapp.flow_setup'", [s.tenantId])).length).toBe(1);
  });

  it("books a new client through the Flow: services, live times, name and WhatsApp opt-in; a taken time sends them back", async () => {
    const s = await waSalon();
    expect((await call(h, "POST", "/whatsapp/flows/booking", { token: s.token })).body.status).toBe("published");
    const mobile = phone();
    await write(s, { phone: mobile, name: "Ravi Kumar" }, tap("menu:book", "Book"));
    const [msg] = await answers(s, mobile, 1);
    expect(msg!.body.interactive).toMatchObject({ type: "flow", action: { name: "flow", parameters: { flow_message_version: "3", flow_action: "data_exchange", flow_cta: "Book now" } } });
    const token = msg!.body.interactive.action.parameters.flow_token as string;

    expect((await app(s, { action: "ping" })).body).toEqual({ status: 200, body: { data: { status: "active" } } });
    const init = (await app(s, { action: "INIT", flowToken: token })).body.body;
    expect(init.screen).toBe("SERVICES");
    expect(init.data.services.map((x: { title: string }) => x.title)).toEqual(expect.arrayContaining(["Cut", "Colour"]));

    const picked = (await app(s, { action: "data_exchange", screen: "SERVICES", flowToken: token, data: { step: "services", services: [s.svc.cut] } })).body.body;
    expect(picked.screen).toBe("WHEN");
    expect(picked.data.staff.map((x: { id: string }) => x.id)).toEqual(["any", ...s.staff]);
    expect(picked.data).toMatchObject({ has_times: false, service_ids: [s.svc.cut], min_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });

    const day = nextWeekday(3);
    const times = (await app(s, { action: "data_exchange", screen: "WHEN", flowToken: token, data: { step: "times", service_ids: [s.svc.cut], staff: s.staff[0], date: day } })).body.body;
    expect(times.data.has_times).toBe(true);
    const eleven = (times.data.times as { id: string; title: string }[]).find((x) => x.title.startsWith("11:00"))!;
    expect(eleven.id).toBe(`${day}T05:30:00.000Z`);

    const confirm = (await app(s, { action: "data_exchange", screen: "WHEN", flowToken: token, data: { step: "confirm", service_ids: [s.svc.cut], staff: s.staff[0], date: day, time: eleven.id } })).body.body;
    expect(confirm.screen).toBe("CONFIRM");
    expect(confirm.data).toMatchObject({ ask_name: true, staff_id: s.staff[0], starts_at: eleven.id });
    expect(confirm.data.summary).toMatch(/^Cut\n.*11:00.*\nAsha$/);

    const done = (await app(s, { action: "data_exchange", screen: "CONFIRM", flowToken: token, data: { step: "book", service_ids: [s.svc.cut], staff: s.staff[0], starts_at: eleven.id, name: "Ravi Kumar", opt_in: true } })).body.body;
    expect(done).toMatchObject({ screen: "SUCCESS", data: { extension_message_response: { params: { flow_token: token, ref: expect.any(String) } } } });
    const ref = done.data.extension_message_response.params.ref as string;
    const [a] = await q("SELECT a.source, a.status, c.first_name, c.last_name, c.opt_in_whatsapp, c.id AS client FROM appointments a JOIN clients c ON c.id = a.client_id WHERE a.tenant_id = $1 AND a.ref_code = $2", [s.tenantId, ref]);
    expect(a).toMatchObject({ source: "whatsapp", first_name: "Ravi", last_name: "Kumar", opt_in_whatsapp: true });
    const [consent] = await q("SELECT source, wording FROM marketing_consents WHERE client_id = $1 AND channel = 'whatsapp' AND granted", [a.client]);
    expect(consent).toMatchObject({ source: "whatsapp_flow", wording: expect.stringMatching(/booking updates and reminders/) });
    // The answer in the chat, with the change-or-cancel link.
    const booked = (await answers(s, mobile, 2))[1]!.body.text.body as string;
    expect(booked).toMatch(/^Booked! .*11:00[^:]*: Cut\. Change or cancel: http\S+\/manage\/\S+\?token=/);
    // The token is spent; its completion message doesn't reach the Inbox.
    expect((await app(s, { action: "INIT", flowToken: token })).body.status).toBe(427);
    await write(s, { phone: mobile }, { type: "interactive", interactive: { type: "nfm_reply", nfm_reply: { name: "flow", body: "Sent", response_json: JSON.stringify({ flow_token: token, ref }) } } });
    expect(await inbox(s)).toEqual([]);

    // Someone else picks the same time: back to the times, saying so; the time is gone from the list.
    const other = phone();
    await write(s, { phone: other }, tap("menu:book", "Book"));
    const t2 = (await answers(s, other, 1))[0]!.body.interactive.action.parameters.flow_token as string;
    const again = (await app(s, { action: "data_exchange", screen: "CONFIRM", flowToken: t2, data: { step: "book", service_ids: [s.svc.cut], staff: s.staff[0], starts_at: eleven.id, name: "Late", opt_in: false } })).body.body;
    expect(again.screen).toBe("WHEN");
    expect(again.data).toMatchObject({ show_note: true, note: "That time was just taken. Please pick another." });
    expect((again.data.times as { id: string }[]).some((x) => x.id === eleven.id)).toBe(false);
  });

  it("a known client isn't asked their name and keeps it", async () => {
    const s = await waSalon();
    await call(h, "POST", "/whatsapp/flows/booking", { token: s.token });
    const mobile = phone();
    const client = (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", phone: mobile } })).body.id as string;
    await write(s, { phone: mobile }, tap("menu:book", "Book"));
    const token = (await answers(s, mobile, 1))[0]!.body.interactive.action.parameters.flow_token as string;
    const day = nextWeekday(4);
    const startsAt = `${day}T08:30:00.000Z`;
    const confirm = (await app(s, { action: "data_exchange", screen: "WHEN", flowToken: token, data: { step: "confirm", service_ids: [s.svc.colour], staff: "any", date: day, time: startsAt } })).body.body;
    expect(confirm.data).toMatchObject({ ask_name: false, staff_id: "any" });
    expect(confirm.data.summary).toMatch(/Anyone available$/);
    const done = (await app(s, { action: "data_exchange", screen: "CONFIRM", flowToken: token, data: { step: "book", service_ids: [s.svc.colour], staff: "any", starts_at: startsAt, name: "Someone Else", opt_in: false } })).body.body;
    expect(done.screen).toBe("SUCCESS");
    const [c] = await q("SELECT first_name, last_name, opt_in_whatsapp FROM clients WHERE id = $1", [client]);
    expect(c).toEqual({ first_name: "Maya", last_name: "Patel", opt_in_whatsapp: false });
    expect((await q("SELECT 1 FROM appointments WHERE client_id = $1 AND source = 'whatsapp'", [client])).length).toBe(1);
  });

  it("the endpoint refuses what Meta would: a bad signature (432), what it can't decrypt (421), an unknown token (427)", async () => {
    const s = await waSalon();
    await call(h, "POST", "/whatsapp/flows/booking", { token: s.token });
    const url = `/api/v1/hooks/whatsapp/flow/${s.tenantId}`;
    const send = (payload: string, sig = `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}`) => h.app.inject({ method: "POST", url, headers: { "content-type": "application/json", "x-hub-signature-256": sig }, payload });
    // Sealed with a key that isn't the salon's: can't be opened.
    const stranger = waFlowClient(waFlowKeyPair().publicPem).seal({ version: "3.0", action: "ping" });
    expect((await send(JSON.stringify(stranger.body), "sha256=00")).statusCode).toBe(432);
    expect((await send(JSON.stringify(stranger.body))).statusCode).toBe(421);
    expect((await send(JSON.stringify({ hello: "world" }))).statusCode).toBe(421);
    expect((await app(s, { action: "INIT", flowToken: "not-a-token" })).body.status).toBe(427);
    // Another salon's token doesn't open this salon's Flow.
    const other = await waSalon();
    await call(h, "POST", "/whatsapp/flows/booking", { token: other.token });
    const mobile = phone();
    await write(other, { phone: mobile }, tap("menu:book", "Book"));
    const theirs = (await answers(other, mobile, 1))[0]!.body.interactive.action.parameters.flow_token as string;
    expect((await app(s, { action: "INIT", flowToken: theirs })).body.status).toBe(427);
    expect((await app(other, { action: "INIT", flowToken: theirs })).body.body.screen).toBe("SERVICES");
    // Setting up needs settings.manage.
    expect((await call(h, "POST", "/whatsapp/flows/booking", {})).status).toBe(401);
  });
});
