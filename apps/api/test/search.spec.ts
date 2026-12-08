// Phase 14 search (PLAN.md §2K "Command palette (⌘K): search clients/appointments/products"; GET /search?q=): grouped
// results, each group only for those who may see it and within it only what they may see (clients.own,
// appointments.own, tasks of their own, the inventory module), ranked exact phone / reference first, then a name that
// starts with the query, then similar names; LIKE's own characters are taken literally; never another salon's.
import { escapeLike, groupsFor } from "../src/modules/search/search.service";
import { at, bookIn, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, joinAs, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const book = bookIn(() => h);
const TUESDAY = nextWeekday(2);
let n = 0;
const mobile = () => `+9198${String(Date.now() % 10_000_000).padStart(7, "0")}${++n % 10}`;
async function client(s: Salon, firstName: string, lastName: string, phone = mobile()) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName, lastName, phone } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return { id: r.body.id as string, phone };
}
type Hit = { id: string; title: string; subtitle: string | null; link: string };
type Result = Record<"clients" | "appointments" | "leads" | "tasks" | "products", Hit[]>;
async function search(token: string, text: string, extra = ""): Promise<Result> {
  const r = await call(h, "GET", `/search?q=${encodeURIComponent(text)}${extra}`, { token });
  expect(r.status).toBe(200);
  return r.body as Result;
}

describe("search helpers", () => {
  it("escapes LIKE's characters", () => {
    expect(escapeLike("50%_off\\")).toBe("50\\%\\_off\\\\");
  });
  it("offers only the groups the caller may see", () => {
    const all = ["bookings", "crm", "inventory"];
    expect([...groupsFor({ perms: ["clients.own", "appointments.own", "tasks.use"] as never, modules: all, staffId: "s" })].sort()).toEqual(["appointments", "clients", "tasks"]);
    expect([...groupsFor({ perms: ["clients.view", "inventory.view", "tasks.use"] as never, modules: ["crm"], staffId: null })].sort()).toEqual(["clients", "leads", "tasks"]);
  });
});

describe("GET /search", () => {
  it("finds clients, appointments, leads, tasks and products, each with its page", async () => {
    const s = await salonIn(h);
    const c = await client(s, "Zarina", "Kapoor");
    const appt = await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "11:00"), clientId: c.id });
    expect(appt.status).toBe(201);
    const lead = await call(h, "POST", "/leads", { token: s.token, body: { name: "Zarina Sheikh", phone: "9811122233" } });
    const t = await call(h, "POST", "/tasks", { token: s.token, body: { title: "Call Zarina about colour" } });
    const p = await call(h, "POST", "/inventory/products", { token: s.token, body: { name: "Zarina Serum", sellPrice: "10", sku: "ZS-1" } });
    expect(p.status).toBe(201);
    const r = await search(s.token, "zarina");
    expect(r.clients.map((x) => x.link)).toEqual([`/contacts/${c.id}`]);
    expect(r.appointments.map((x) => [x.id, x.link])).toEqual([[appt.body.id, `/calendar/${TUESDAY}`]]);
    expect(r.leads.map((x) => x.link)).toEqual([`/deals/${lead.body.id}`]);
    expect(r.tasks.map((x) => x.link)).toEqual([`/tasks/${t.body.id}`]);
    expect(r.products.map((x) => x.link)).toEqual([`/inventory/${p.body.id}`]);
    expect((await search(s.token, "ZS-1")).products[0]!.id).toBe(p.body.id);
  });

  it("ranks an exact phone first, then names that start with the query, then similar ones; keeps to the limit", async () => {
    const s = await salonIn(h);
    const exact = await client(s, "Noor", "Ali");
    const prefix = await client(s, "Annapurna", "Das");
    const inside = await client(s, "Joanna", "Fern");
    const typed = `0${exact.phone.slice(3)}`;
    expect((await search(s.token, typed)).clients[0]!.id).toBe(exact.id);
    const r = await search(s.token, "anna");
    expect(r.clients.map((x) => x.id)).toEqual([prefix.id, inside.id]);
    for (let i = 0; i < 4; i++) await client(s, `Annabel${i}`, "Roy");
    expect((await search(s.token, "anna", "&limit=3")).clients).toHaveLength(3);
    // a typo still finds a close name (pg_trgm)
    expect((await search(s.token, "Annapurma")).clients.map((x) => x.id)).toContain(prefix.id);
  });

  it("takes %, _ and \\ literally", async () => {
    const s = await salonIn(h);
    await client(s, "Plain", "Name");
    await call(h, "POST", "/tasks", { token: s.token, body: { title: "Refund 50% deposit" } });
    for (const text of ["%%", "__", "\\\\", "%_"]) {
      const r = await search(s.token, text);
      expect(r.clients).toHaveLength(0);
    }
    expect((await search(s.token, "50%")).tasks).toHaveLength(1);
    expect((await search(s.token, "5_%")).tasks).toHaveLength(0);
  });

  it("a stylist finds only their clients, their appointments and their tasks; no leads or products", async () => {
    const s = await salonIn(h);
    const stylist = await joinAs(h, s.token, "staff");
    const member = ((await call(h, "GET", "/members", { token: s.token })).body.data as Array<{ id: string; email: string }>).find((m) => m.email === stylist.email)!.id;
    expect((await call(h, "PATCH", `/staff/${s.staff[0]}`, { token: s.token, body: { memberId: member } })).status).toBe(200);
    const mine = await client(s, "Ophelia", "Mine");
    const theirs = await client(s, "Ophelia", "Theirs");
    const a1 = await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "12:00"), clientId: mine.id });
    const a2 = await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[1], startsAt: at(TUESDAY, "12:00"), clientId: theirs.id });
    expect([a1.status, a2.status]).toEqual([201, 201]);
    await call(h, "POST", "/leads", { token: s.token, body: { name: "Ophelia Lead" } });
    await call(h, "POST", "/tasks", { token: s.token, body: { title: "Ophelia owner task" } });
    const own = await call(h, "POST", "/tasks", { token: stylist.token, body: { title: "Ophelia stylist task" } });
    const r = await search(stylist.token, "ophelia");
    expect(r.clients.map((x) => x.id)).toEqual([mine.id]);
    expect(r.appointments.map((x) => x.id)).toEqual([a1.body.id]);
    expect(r.tasks.map((x) => x.id)).toEqual([own.body.id]);
    expect(r.leads).toEqual([]);
    expect(r.products).toEqual([]);
    const owner = await search(s.token, "ophelia");
    expect(owner.clients).toHaveLength(2);
    expect(owner.tasks).toHaveLength(2);
  });

  it("never shows another salon's records; validates the query", async () => {
    const s = await salonIn(h);
    await client(s, "Isolde", "Hidden");
    await call(h, "POST", "/leads", { token: s.token, body: { name: "Isolde Lead" } });
    const other = await salonIn(h);
    const r = await search(other.token, "isolde");
    expect(Object.values(r).flat()).toEqual([]);
    expect((await call(h, "GET", "/search", { token: s.token })).status).toBe(400);
    expect((await call(h, "GET", `/search?q=${"x".repeat(101)}`, { token: s.token })).status).toBe(400);
    expect((await call(h, "GET", "/search?q=a")).status).toBe(401);
  });

  it("needs 2 characters (400 for one); under 3 only prefixes match, 3 or more also inside and similar names (Phase 14 review)", async () => {
    const s = await salonIn(h);
    const first = await client(s, "Zyrah", "Moon");
    const last = await client(s, "Opal", "Zyler");
    const inside = await client(s, "Mazy", "Kell");
    for (const q1 of ["z", " z ", "%"]) {
      const r = await call(h, "GET", `/search?q=${encodeURIComponent(q1)}`, { token: s.token });
      expect([q1, r.status, r.body.error?.code]).toEqual([q1, 400, "VALIDATION_ERROR"]);
    }
    expect((await search(s.token, "zy")).clients.map((x) => x.id).sort()).toEqual([first.id, last.id].sort());
    expect((await search(s.token, "az")).clients).toEqual([]);
    expect((await search(s.token, "azy")).clients.map((x) => x.id)).toEqual([inside.id]);
  });

  it("an appointment of a deleted client is found by its reference only, without the client's name (Phase 14 review)", async () => {
    const s = await salonIn(h);
    const gone = await client(s, "Quorra", "Erased");
    const ap = await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "15:00"), clientId: gone.id });
    expect(ap.status).toBe(201);
    expect((await search(s.token, "quorra")).appointments.map((x) => x.id)).toEqual([ap.body.id]);
    expect((await call(h, "DELETE", `/clients/${gone.id}`, { token: s.token })).status).toBeLessThan(300);
    expect((await search(s.token, "quorra")).appointments).toEqual([]);
    const byRef = (await search(s.token, ap.body.refCode as string)).appointments;
    expect(byRef.map((x) => x.id)).toEqual([ap.body.id]);
    expect(byRef[0]!.title).toBe(ap.body.refCode);
  });
});
