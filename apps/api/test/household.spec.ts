// Phase 17, acceptance #24 "the household": several clients on one phone number (a family). On the client page,
// "Add family member on this number" makes a second profile in the holder's household (without a number of its own),
// the household is listed, and a member can be unlinked; each change is audited. On WhatsApp (the AI and the menu's
// booking Flow) and on the phone (the receptionist's tools), a booking from a shared number first asks whom it is for,
// then books for that person; someone new, once confirmed, joins the household. AI_MODE=fake plays OpenAI
// (POST /dev/ai/script), CHANNELS_MODE=fake plays Meta, and POST /dev/whatsapp/flow plays the WhatsApp app.
import { createHmac } from "node:crypto";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, joinAs, openHarness } from "./support";

const TOKEN = "voice-internal-token-for-tests-0123456789";
const APP_SECRET = "fake-meta-app-secret-for-tests";
const DAY = nextWeekday(2);

let h: Harness;
beforeAll(async () => {
  h = await openHarness({ VOICE_INTERNAL_TOKEN: TOKEN });
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const indian = () => `+9197${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
const canadian = () => `+1416${String(Date.now() % 10_000_000).padStart(7, "0").slice(0, 5)}${String(++n % 100).padStart(2, "0")}`;
type View = { phone: string | null; members: { id: string; name: string; firstName: string; lastName: string | null; holdsNumber: boolean }[] };

/** Priya holds the number; Anya is added on it from Priya's page. */
async function family(s: Salon, mobile: string) {
  const holder = (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Priya", lastName: "Shah", phone: mobile } })).body.id as string;
  const r = await call(h, "POST", `/clients/${holder}/household`, { token: s.token, body: { firstName: "Anya", lastName: "Shah" } });
  expect(r.status).toBe(201);
  return { holder, member: r.body.added as string };
}

describe("the household on the client page", () => {
  it("adds a family member on the number, lists everyone on both pages, unlinks; each change is audited", async () => {
    const s = await salonIn(h);
    const mobile = indian();
    const holder = (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Priya", lastName: "Shah", phone: mobile } })).body.id as string;
    // Alone on the number: just the client.
    expect((await call(h, "GET", `/clients/${holder}/household`, { token: s.token })).body).toEqual({ phone: mobile, members: [{ id: holder, name: "Priya Shah", firstName: "Priya", lastName: "Shah", holdsNumber: true }] });

    const added = await call(h, "POST", `/clients/${holder}/household`, { token: s.token, body: { firstName: "Anya", lastName: "Shah", birthday: "2015-04-02" } });
    expect(added.status).toBe(201);
    const member = added.body.added as string;
    expect(added.body.members.map((m: View["members"][number]) => [m.name, m.holdsNumber])).toEqual([
      ["Priya Shah", true],
      ["Anya Shah", false],
    ]);
    // A second profile without a number of its own, in the holder's household; the holder stays the number's contact.
    const rows = await q("SELECT id, phone_e164, household_id, is_primary_contact, source, birthday::text AS birthday FROM clients WHERE id = ANY($1) ORDER BY created_at", [[holder, member]]);
    expect(rows).toEqual([
      { id: holder, phone_e164: mobile, household_id: expect.any(String), is_primary_contact: true, source: null, birthday: null },
      { id: member, phone_e164: null, household_id: rows[0].household_id, is_primary_contact: false, source: "family member", birthday: "2015-04-02" },
    ]);
    // From the member's page, the same household; adding from there adds on the holder's number.
    expect((await call(h, "GET", `/clients/${member}/household`, { token: s.token })).body).toEqual({ phone: mobile, members: added.body.members });
    const third = await call(h, "POST", `/clients/${member}/household`, { token: s.token, body: { firstName: "Kabir" } });
    expect(third.body.members.map((m: View["members"][number]) => m.firstName)).toEqual(["Priya", "Anya", "Kabir"]);
    const kabir = third.body.added as string;

    // The holder can't leave (the others would have no number); someone not in it can't be unlinked.
    expect((await call(h, "DELETE", `/clients/${member}/household/${holder}`, { token: s.token })).body.error.code).toBe("HOLDS_NUMBER");
    const outsider = (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Other" } })).body.id as string;
    expect((await call(h, "DELETE", `/clients/${holder}/household/${outsider}`, { token: s.token })).body.error.code).toBe("NOT_IN_HOUSEHOLD");

    const left = await call(h, "DELETE", `/clients/${holder}/household/${kabir}`, { token: s.token });
    expect(left.status).toBe(200);
    expect(left.body.members.map((m: View["members"][number]) => m.firstName)).toEqual(["Priya", "Anya"]);
    // Kabir stays a client, on his own.
    expect((await call(h, "GET", `/clients/${kabir}/household`, { token: s.token })).body).toEqual({ phone: null, members: [{ id: kabir, name: "Kabir", firstName: "Kabir", lastName: null, holdsNumber: false }] });
    expect((await call(h, "GET", `/clients/${kabir}`, { token: s.token })).status).toBe(200);
    // The last one leaving ends the household.
    const hid = rows[0].household_id as string;
    expect((await call(h, "DELETE", `/clients/${member}/household/${member}`, { token: s.token })).body.members).toEqual([{ id: member, name: "Anya Shah", firstName: "Anya", lastName: "Shah", holdsNumber: false }]);
    expect(await q("SELECT household_id, is_primary_contact FROM clients WHERE id = ANY($1)", [[holder, member]])).toEqual([
      { household_id: null, is_primary_contact: true },
      { household_id: null, is_primary_contact: true },
    ]);
    expect((await q("SELECT deleted_at FROM households WHERE id = $1", [hid]))[0].deleted_at).not.toBeNull();
    expect((await call(h, "DELETE", `/clients/${member}/household/${member}`, { token: s.token })).body.error.code).toBe("NOT_IN_HOUSEHOLD");

    const audit = await q("SELECT action, entity_id, diff, user_id FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'client.household.%' ORDER BY created_at", [s.tenantId]);
    expect(audit.map((a) => [a.action, a.entity_id])).toEqual([
      ["client.household.add", member],
      ["client.household.add", kabir],
      ["client.household.unlink", kabir],
      ["client.household.unlink", member],
    ]);
    expect(audit[0]).toMatchObject({ diff: { holder, phone: mobile, name: "Anya Shah" }, user_id: expect.any(String) });
  });

  it("needs a number to share and a first name; at most 10 on a number", async () => {
    const s = await salonIn(h);
    const bare = (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "No", lastName: "Phone" } })).body.id as string;
    expect((await call(h, "POST", `/clients/${bare}/household`, { token: s.token, body: { firstName: "Kid" } })).body.error.code).toBe("NO_NUMBER");
    const { holder } = await family(s, indian());
    expect((await call(h, "POST", `/clients/${holder}/household`, { token: s.token, body: { firstName: "" } })).status).toBe(400);
    expect((await call(h, "POST", `/clients/${holder}/household`, { token: s.token, body: {} })).status).toBe(400);
    for (let i = 0; i < 8; i++) expect((await call(h, "POST", `/clients/${holder}/household`, { token: s.token, body: { firstName: `Kid${i}` } })).status).toBe(201);
    expect((await call(h, "POST", `/clients/${holder}/household`, { token: s.token, body: { firstName: "Eleventh" } })).body.error.code).toBe("HOUSEHOLD_FULL");
  });

  it("changes need clients.edit; another salon sees nothing", async () => {
    const s = await salonIn(h);
    const { holder, member } = await family(s, indian());
    const recep = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", `/clients/${holder}/household`, { token: recep.token })).body.members).toHaveLength(2);
    expect((await call(h, "POST", `/clients/${holder}/household`, { token: recep.token, body: { firstName: "Mira" } })).status).toBe(201);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "POST", `/clients/${holder}/household`, { token: stylist.token, body: { firstName: "X" } })).status).toBe(403);
    expect((await call(h, "DELETE", `/clients/${holder}/household/${member}`, { token: stylist.token })).status).toBe(403);

    const other = await salonIn(h);
    expect((await call(h, "GET", `/clients/${holder}/household`, { token: other.token })).status).toBe(404);
    expect((await call(h, "POST", `/clients/${holder}/household`, { token: other.token, body: { firstName: "X" } })).status).toBe(404);
    expect((await call(h, "DELETE", `/clients/${holder}/household/${member}`, { token: other.token })).status).toBe(404);
    expect((await q("SELECT count(*)::int AS n FROM clients WHERE household_id = (SELECT household_id FROM clients WHERE id = $1)", [holder]))[0].n).toBe(3);
  });
});

/* ---------------- WhatsApp ---------------- */

type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Sent = { method: string; account: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- Meta request bodies are checked field by field
type Req = { instructions: string; input: Array<Record<string, any>> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- OpenAI request items

async function waSalon(ai: boolean): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  if (ai) expect((await call(h, "PUT", "/whatsapp/ai", { token: s.token, body: { enabled: true } })).body.enabled).toBe(true);
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
const hook = (payload: string) =>
  h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
async function write(s: WaSalon, from: string, message: Record<string, unknown>) {
  const value = { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, contacts: [{ profile: { name: "Priya" }, wa_id: from.slice(1) }], messages: [{ from: from.slice(1), id: `wamid.hh.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] };
  expect((await hook(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value }] }] }))).statusCode).toBe(200);
}
const text = (body: string) => ({ type: "text", text: { body } });
const tap = (id: string, title = "x") => ({ type: "interactive", interactive: { type: "list_reply", list_reply: { id, title } } });
const sentTo = async (s: WaSalon, to: string) =>
  ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data.filter((c) => c.method === "messages" && c.body.to === to.replace(/^\+/, "")).reverse();
async function answers(s: WaSalon, to: string, count: number) {
  for (let i = 0; i < 100; i++) {
    const m = await sentTo(s, to);
    if (m.length >= count) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`expected ${count} WhatsApp answers to ${to}`);
}
/** The first interactive message of this type sent after the `before`-th one. */
async function next(s: WaSalon, to: string, before: number, type: "list" | "flow") {
  for (let i = 0; i < 100; i++) {
    const m = (await sentTo(s, to)).slice(before).find((x) => x.body.interactive?.type === type);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no ${type} message to ${to}`);
}
const app = (s: WaSalon, body: Record<string, unknown>) => call(h, "POST", "/dev/whatsapp/flow", { origin: null, body: { phoneNumberId: s.phoneNumberId, ...body } });
const script = async (s: Salon, answers: unknown[]) => expect((await call(h, "POST", "/dev/ai/script", { body: { tenantId: s.tenantId, answers, transcripts: [] } })).status).toBe(200);
const asked = async (s: Salon) => ((await call(h, "GET", `/dev/ai/calls?tenantId=${s.tenantId}`)).body.data as Array<Req & { transcription?: unknown }>).reverse().filter((c) => !c.transcription);
const outputs = (r: Req) => r.input.filter((i) => i.type === "function_call_output").map((i) => JSON.parse(i.output as string) as { success: boolean; message: string; data: any }); // eslint-disable-line @typescript-eslint/no-explicit-any -- tool data
async function botAnswers(s: WaSalon, count: number) {
  for (let i = 0; i < 200; i++) {
    const r = await asked(s);
    if (r.length >= count) return r;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error(`the model wasn't asked ${count} times`);
}
const clientOf = async (s: Salon, ref: string) => (await q("SELECT a.client_id, a.source FROM appointments a WHERE a.tenant_id = $1 AND a.ref_code = $2", [s.tenantId, ref]))[0] as { client_id: string; source: string };

describe("WhatsApp on a shared number", () => {
  it("the AI is told who shares the number, asks before booking, books for the chosen person, and adds someone new", async () => {
    const s = await waSalon(true);
    const mobile = indian();
    const { holder, member } = await family(s, mobile);
    const [asha] = s.staff;

    // The model tries to book without saying for whom: the tool says to ask, with their names.
    await script(s, [{ calls: [{ name: "book_appointment", arguments: { service_ids: [s.svc.cut], staff_id: asha, starts_at: at(DAY, "10:00") } }] }, { text: "Who is the booking for: Priya or Anya?" }]);
    await write(s, mobile, text("Book a cut tomorrow 10am with Asha"));
    let reqs = await botAnswers(s, 2);
    expect(reqs[0]!.instructions).toContain("Several clients of the salon share this phone number: Priya, Anya.");
    expect(reqs[0]!.instructions).toContain("pass that first name as `person` to book_appointment");
    expect(reqs[0]!.instructions).not.toContain("You are talking to Priya");
    expect(outputs(reqs[1]!)[0]).toMatchObject({ success: false, message: expect.stringContaining("Several people share this number (Priya, Anya)") });
    expect(await q("SELECT 1 FROM appointments WHERE tenant_id = $1", [s.tenantId])).toEqual([]);

    // A name that isn't one of them: ask again.
    await script(s, [{ calls: [{ name: "book_appointment", arguments: { service_ids: [s.svc.cut], staff_id: asha, starts_at: at(DAY, "10:00"), person: "Zoe" } }] }, { text: "Zoe isn't on this number. Is it someone new?" }]);
    await write(s, mobile, text("for Zoe"));
    reqs = await botAnswers(s, 4);
    expect(outputs(reqs[3]!).at(-1)).toMatchObject({ success: false, message: expect.stringContaining('"Zoe" isn\'t one of the people on this number (Priya, Anya)') });

    // "For Anya": booked for Anya's profile.
    await script(s, [{ calls: [{ name: "book_appointment", arguments: { service_ids: [s.svc.cut], staff_id: asha, starts_at: at(DAY, "10:00"), person: "anya" } }] }, { text: "Booked for Anya." }]);
    await write(s, mobile, text("Sorry, it's for Anya"));
    reqs = await botAnswers(s, 6);
    const booked = outputs(reqs[5]!).at(-1)!;
    expect(booked).toMatchObject({ success: true, data: { for: "Anya Shah", ref: expect.any(String) } });
    expect(await clientOf(s, booked.data.ref)).toEqual({ client_id: member, source: "whatsapp" });

    // Someone new, confirmed: joins the household and is booked.
    await script(s, [{ calls: [{ name: "book_appointment", arguments: { service_ids: [s.svc.cut], staff_id: asha, starts_at: at(DAY, "11:00"), person: "Zoe Shah", new_person: true } }] }, { text: "Booked for Zoe." }]);
    await write(s, mobile, text("Yes, Zoe Shah is my niece, book her at 11"));
    reqs = await botAnswers(s, 8);
    const zoe = outputs(reqs[7]!).at(-1)!;
    expect(zoe).toMatchObject({ success: true, data: { for: "Zoe Shah" } });
    const [z] = await q("SELECT c.id, c.first_name, c.last_name, c.phone_e164, c.household_id = (SELECT household_id FROM clients WHERE id = $2) AS same FROM appointments a JOIN clients c ON c.id = a.client_id WHERE a.tenant_id = $1 AND a.ref_code = $3", [s.tenantId, holder, zoe.data.ref]);
    expect(z).toMatchObject({ first_name: "Zoe", last_name: "Shah", phone_e164: null, same: true });
    expect((await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'client.household.add' AND entity_id = $2", [s.tenantId, z.id]))[0].diff).toMatchObject({ holder, via: "ai" });
    // Each booking was for its person; the holder has none of them.
    expect(await q("SELECT 1 FROM appointments WHERE client_id = $1", [holder])).toEqual([]);
  });

  it("the menu's Book asks whom it is for (first names and someone else), then the Flow books for that person", async () => {
    const s = await waSalon(false);
    expect((await call(h, "POST", "/whatsapp/flows/booking", { token: s.token })).body.status).toBe("published");
    const mobile = indian();
    const { holder, member } = await family(s, mobile);
    const day = nextWeekday(4);

    await write(s, mobile, tap("menu:book", "Book"));
    const [list] = await answers(s, mobile, 1);
    expect(list!.body.interactive).toMatchObject({ type: "list", body: { text: "Who is this booking for?" }, action: { button: "Choose" } });
    expect(list!.body.interactive.action.sections[0].rows).toEqual([
      { id: `person:${holder}`, title: "Priya" },
      { id: `person:${member}`, title: "Anya" },
      { id: "person:new", title: "Someone else" },
    ]);

    // Anya: the Flow, which knows her and books for her.
    await write(s, mobile, tap(`person:${member}`, "Anya"));
    const flow = (await answers(s, mobile, 2))[1]!;
    expect(flow.body.interactive.type).toBe("flow");
    const token = flow.body.interactive.action.parameters.flow_token as string;
    const startsAt = `${day}T08:30:00.000Z`;
    const confirm = (await app(s, { action: "data_exchange", screen: "WHEN", flowToken: token, data: { step: "confirm", service_ids: [s.svc.cut], staff: "any", date: day, time: startsAt } })).body.body;
    expect(confirm.data).toMatchObject({ ask_name: false });
    const done = (await app(s, { action: "data_exchange", screen: "CONFIRM", flowToken: token, data: { step: "book", service_ids: [s.svc.cut], staff: "any", starts_at: startsAt, name: "", opt_in: false } })).body.body;
    expect(done.screen).toBe("SUCCESS");
    expect(await q("SELECT 1 FROM appointments WHERE client_id = $1 AND source = 'whatsapp'", [member])).toHaveLength(1);
    expect(await q("SELECT 1 FROM appointments WHERE client_id = $1", [holder])).toEqual([]);

    // Someone else: the Flow asks their name, and they join the household.
    let before = (await sentTo(s, mobile)).length;
    await write(s, mobile, tap("menu:book", "Book"));
    await next(s, mobile, before, "list");
    before = (await sentTo(s, mobile)).length;
    await write(s, mobile, tap("person:new", "Someone else"));
    const t2 = (await next(s, mobile, before, "flow")).body.interactive.action.parameters.flow_token as string;
    const later = `${day}T09:30:00.000Z`;
    const c2 = (await app(s, { action: "data_exchange", screen: "WHEN", flowToken: t2, data: { step: "confirm", service_ids: [s.svc.cut], staff: "any", date: day, time: later } })).body.body;
    expect(c2.data).toMatchObject({ ask_name: true });
    expect((await app(s, { action: "data_exchange", screen: "CONFIRM", flowToken: t2, data: { step: "book", service_ids: [s.svc.cut], staff: "any", starts_at: later, name: "Kabir Shah", opt_in: false } })).body.body.screen).toBe("SUCCESS");
    const [k] = await q("SELECT c.id, c.first_name, c.last_name, c.phone_e164, c.household_id = (SELECT household_id FROM clients WHERE id = $1) AS same FROM appointments a JOIN clients c ON c.id = a.client_id WHERE a.tenant_id = $2 AND a.starts_at = $3", [holder, s.tenantId, later]);
    expect(k).toMatchObject({ first_name: "Kabir", last_name: "Shah", phone_e164: null, same: true });
    expect((await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'client.household.add' AND entity_id = $2", [s.tenantId, k.id]))[0].diff).toMatchObject({ holder, via: "whatsapp_flow" });
    // The holder's name is untouched by a booking for someone else.
    expect((await q("SELECT first_name, last_name FROM clients WHERE id = $1", [holder]))[0]).toEqual({ first_name: "Priya", last_name: "Shah" });

    // A person id that isn't on this number (another salon's client): the Flow, for the number's own client.
    const other = await salonIn(h);
    const stranger = (await call(h, "POST", "/clients", { token: other.token, body: { firstName: "Stranger" } })).body.id as string;
    before = (await sentTo(s, mobile)).length;
    await write(s, mobile, tap(`person:${stranger}`, "Stranger"));
    const t3 = (await next(s, mobile, before, "flow")).body.interactive.action.parameters.flow_token as string;
    const third = `${day}T10:30:00.000Z`;
    const r3 = await app(s, { action: "data_exchange", screen: "CONFIRM", flowToken: t3, data: { step: "book", service_ids: [s.svc.cut], staff: "any", starts_at: third, name: "", opt_in: false } });
    expect([r3.status, r3.body?.body?.screen, JSON.stringify(r3.body).slice(0, 300)]).toEqual([200, "SUCCESS", expect.any(String)]);
    expect((await q("SELECT client_id FROM appointments WHERE tenant_id = $1 AND starts_at = $2", [s.tenantId, third]))[0].client_id).toBe(holder);
    expect(await q("SELECT 1 FROM appointments WHERE client_id = $1", [stranger])).toEqual([]);
  });

  it("one person on the number: Book opens the Flow straight away, as before", async () => {
    const s = await waSalon(false);
    await call(h, "POST", "/whatsapp/flows/booking", { token: s.token });
    const mobile = indian();
    await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Solo", phone: mobile } });
    await write(s, mobile, tap("menu:book", "Book"));
    expect((await answers(s, mobile, 1))[0]!.body.interactive.type).toBe("flow");
  });
});

/* ---------------- the phone receptionist ---------------- */

async function aCall(s: Salon, from: string) {
  const [row] = await q(`INSERT INTO calls (tenant_id, direction, from_e164, to_e164, provider, status, started_at) VALUES ($1, 'inbound', $2, '+15145550100', 'twilio', 'in_progress', now()) RETURNING id`, [s.tenantId, from]);
  return row.id as string;
}
const tool = async (s: Salon, callId: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await call(h, "POST", "/internal/voice/tools", { origin: null, headers: { authorization: `Bearer ${TOKEN}` }, body: { tenantId: s.tenantId, callId, tool: name, args } });
  expect([name, r.status]).toEqual([name, 200]);
  return r.body as { success: boolean; message: string; data?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- tool data
};

describe("the phone receptionist on a shared number", () => {
  it("find_client names everyone on the number and nobody's details; booking asks who, books the named one, adds someone new", async () => {
    const s = await salonIn(h);
    const mobile = canadian();
    const { holder, member } = await family(s, mobile);
    const callId = await aCall(s, mobile);

    const found = await tool(s, callId, "find_client");
    expect(found).toMatchObject({ success: true, data: { client: null, shared_phone: ["Priya", "Anya"] } });
    expect(found.message).toContain("Ask who the booking is for");

    const book = (starts: string, extra: Record<string, unknown> = {}) => tool(s, callId, "book_appointment", { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: at(DAY, starts), ...extra });
    expect(await book("10:00")).toMatchObject({ success: false, message: expect.stringContaining("Ask who the booking is for") });
    expect(await book("10:00", { person: "Zoe" })).toMatchObject({ success: false, message: expect.stringContaining("Ask again; if it's someone new") });
    const anya = await book("10:00", { person: "Anya" });
    expect(anya).toMatchObject({ success: true, data: { for: "Anya Shah" } });
    expect(await clientOf(s, anya.data.ref)).toEqual({ client_id: member, source: "voice" });
    const priya = await book("10:30", { person: "Priya Shah" });
    expect(await clientOf(s, priya.data.ref)).toEqual({ client_id: holder, source: "voice" });

    // The caller confirms it's someone new: a new household member, booked.
    const zoe = await book("11:00", { person: "Zoe", new_person: true });
    expect(zoe).toMatchObject({ success: true, data: { for: "Zoe" } });
    const [z] = await q("SELECT c.id, c.first_name, c.phone_e164, c.household_id = (SELECT household_id FROM clients WHERE id = $1) AS same FROM appointments a JOIN clients c ON c.id = a.client_id WHERE a.tenant_id = $2 AND a.ref_code = $3", [holder, s.tenantId, zoe.data.ref]);
    expect(z).toMatchObject({ first_name: "Zoe", phone_e164: null, same: true });
    expect((await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'client.household.add' AND entity_id = $2", [s.tenantId, z.id]))[0].diff).toMatchObject({ holder, via: "ai" });
    // Now three on the number; the caller's bookings cover all of them.
    expect((await tool(s, callId, "find_client")).data.shared_phone).toEqual(["Priya", "Anya", "Zoe"]);
    expect((await tool(s, callId, "my_appointments")).data.bookings.map((b: { ref: string }) => b.ref).sort()).toEqual([anya.data.ref, priya.data.ref, zoe.data.ref].sort());
  });

  it("one client on the number: books for them without asking, as before", async () => {
    const s = await salonIn(h);
    const mobile = canadian();
    const solo = (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Solo", phone: mobile } })).body.id as string;
    const callId = await aCall(s, mobile);
    expect((await tool(s, callId, "find_client")).data.client).toMatchObject({ first_name: "Solo" });
    const b = await tool(s, callId, "book_appointment", { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: at(DAY, "12:00") });
    expect(await clientOf(s, b.data.ref)).toEqual({ client_id: solo, source: "voice" });
  });
});
