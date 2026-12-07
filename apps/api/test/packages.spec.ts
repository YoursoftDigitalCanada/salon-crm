// Phase 8 packages of prepaid sessions (PLAN.md §2G "memberships/packages (prepaid N sessions)", §5.7 packages /
// client_packages): owners set up packages; the till sells them (taxed as services), and once paid each becomes the
// client's, good until it expires; a service line uses a session and costs nothing; sessions can't be overdrawn, used
// for another service, after the end date or by another client; a void gives sessions back; a package whose sessions
// have been used can't be refunded or voided; another salon sees none of it.
import { type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;

/** An Ontario salon (13 % HST; a cut is 500), a client Isha, and "5 cuts" for 2000, good for 180 days. */
async function salon() {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  const p = await call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province: "ON" } });
  if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Isha" } });
  const pk = await call(h, "POST", "/packages", { token: s.token, body: { name: "5 cuts", price: "2000", validityDays: 180, items: [{ serviceId: s.svc.cut, qty: 5 }] } });
  if (pk.status !== 201) throw new Error(`package: ${pk.status} ${JSON.stringify(pk.body)}`);
  return { ...s, staff: s.staff as [string, string], client: c.body.id as string, pkg: pk.body.id as string };
}
type S = Omit<Salon, "staff"> & { staff: [string, string]; client: string; pkg: string };
const sell = (s: S, body: Record<string, unknown>) => call(h, "POST", "/sales", { token: s.token, body: { clientId: s.client, ...body } });
const buy = (s: S, qty = 1, pay = String(2260 * qty)) => sell(s, { items: [{ type: "package", refId: s.pkg, qty }], payments: [{ method: "card", amount: pay }] });
const mine = async (s: S) => (await call(h, "GET", `/clients/${s.client}/packages`, { token: s.token })).body.data as { id: string; status: string; left: number; remaining: { left: number; total: number; name: string }[]; expiresAt: string | null; invoiceNo: string | null }[];
const useCut = (s: S, clientPackageId: string, qty = 1, extra: Record<string, unknown> = {}) => sell(s, { items: [{ type: "service", refId: s.svc.cut, qty, clientPackageId, ...extra }] });
const refusal = (r: { status: number; body: { error: { fields?: Record<string, string[]> } } }, field: string) => [r.status, r.body.error.fields?.[field]?.[0]];

describe("packages", () => {
  it("set up, listed, changed and removed; the services are checked; only owners and managers change them", async () => {
    const s = await salon();
    const got = await call(h, "GET", `/packages/${s.pkg}`, { token: s.token });
    expect(got.body).toMatchObject({ name: "5 cuts", price: "2000.00", validityDays: 180, sessions: 5, worth: "2500.00", isActive: true, sold: 0, items: [{ serviceId: s.svc.cut, name: "Cut", qty: 5 }] });

    const make = (body: Record<string, unknown>, token = s.token) => call(h, "POST", "/packages", { token, body });
    expect(refusal(await make({ name: "Twice", price: "10", items: [{ serviceId: s.svc.cut, qty: 1 }, { serviceId: s.svc.cut, qty: 2 }] }), "items.1.serviceId")).toEqual([400, "Already in this package"]);
    expect(refusal(await make({ name: "Ghost", price: "10", items: [{ serviceId: "00000000-0000-4000-8000-000000000000", qty: 1 }] }), "items.0.serviceId")).toEqual([404, "Service not found"]);
    expect(refusal(await make({ name: "Free", price: "0", items: [{ serviceId: s.svc.cut, qty: 1 }] }), "price")).toEqual([400, "More than 0"]);
    expect(refusal(await make({ name: "Empty", price: "10", items: [] }), "items")).toEqual([400, "Add at least one service"]);
    expect(refusal(await make({ name: "Long", price: "10", validityDays: 0, items: [{ serviceId: s.svc.cut, qty: 1 }] }), "validityDays")).toEqual([400, "At least 1 day"]);

    const mixed = await make({ name: "Colour club", price: "5000", items: [{ serviceId: s.svc.colour, qty: 2 }, { serviceId: s.svc.cut, qty: 2 }], description: "Two colours, two cuts" });
    expect([mixed.status, mixed.body.sessions, mixed.body.validityDays]).toEqual([201, 4, null]);
    const paused = await call(h, "PATCH", `/packages/${mixed.body.id}`, { token: s.token, body: { isActive: false, price: "4800" } });
    expect([paused.body.isActive, paused.body.price]).toEqual([false, "4800.00"]);
    expect((await call(h, "GET", "/packages?status=inactive", { token: s.token })).body.data.map((p: { name: string }) => p.name)).toEqual(["Colour club"]);
    expect((await call(h, "GET", "/packages", { token: s.token })).body.data.map((p: { name: string }) => p.name)).toEqual(["5 cuts", "Colour club"]);

    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", "/packages", { token: desk.token })).body.data).toHaveLength(2);
    expect((await make({ name: "Nope", price: "10", items: [{ serviceId: s.svc.cut, qty: 1 }] }, desk.token)).status).toBe(403);
    expect((await call(h, "DELETE", `/packages/${mixed.body.id}`, { token: desk.token })).status).toBe(403);
    expect((await call(h, "DELETE", `/packages/${mixed.body.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "GET", `/packages/${mixed.body.id}`, { token: s.token })).status).toBe(404);
    const audit = await q("SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at", [mixed.body.id]);
    expect(audit.map((x: { action: string }) => x.action)).toEqual(["package.create", "package.update", "package.delete"]);
  });

  it("sold at the till, taxed as a service: each one bought becomes the client's once paid, until it ends", async () => {
    const s = await salon();
    const r = await buy(s, 2);
    expect([r.status, r.body.status, r.body.total, r.body.taxTotal]).toEqual([201, "paid", "4520.00", "520.00"]);
    expect(r.body.items[0]).toMatchObject({ type: "package", name: "5 cuts", qty: 2, taxRate: "13" });
    const list = await mine(s);
    expect(list.map((p) => [p.status, p.left, p.invoiceNo])).toEqual([
      ["active", 5, r.body.invoiceNo],
      ["active", 5, r.body.invoiceNo],
    ]);
    expect(list[0]!.remaining).toEqual([{ serviceId: s.svc.cut, name: "Cut", total: 5, left: 5 }]);
    const days = (Date.parse(list[0]!.expiresAt!) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(179.9);
    expect(days).toBeLessThan(180.1);
    expect((await call(h, "GET", `/packages/${s.pkg}`, { token: s.token })).body.sold).toBe(2);

    // Part paid: nothing yet; paid in full: there it is.
    const open = await sell(s, { items: [{ type: "package", refId: s.pkg }], payments: [{ method: "cash", amount: "100" }] });
    expect(await mine(s)).toHaveLength(2);
    await call(h, "POST", `/sales/${open.body.id}/payments`, { token: s.token, body: { payments: [{ method: "card", amount: open.body.balance }] } });
    expect(await mine(s)).toHaveLength(3);

    // No client; a package that isn't on sale.
    expect(refusal(await call(h, "POST", "/sales", { token: s.token, body: { items: [{ type: "package", refId: s.pkg }] } }), "items.0.refId")).toEqual([400, "Choose the client first: the package is theirs"]);
    await call(h, "PATCH", `/packages/${s.pkg}`, { token: s.token, body: { isActive: false } });
    expect(refusal(await buy(s), "items.0.refId")).toEqual([400, "This package isn't on sale"]);
    // Changing the package later doesn't change what was sold.
    await call(h, "PATCH", `/packages/${s.pkg}`, { token: s.token, body: { isActive: true, items: [{ serviceId: s.svc.cut, qty: 3 }], validityDays: 10 } });
    expect((await mine(s))[2]!.remaining[0]!.total).toBe(5);
  });

  it("using sessions: the line costs nothing; never more than are left, another service, after it ends, or someone else's", async () => {
    const s = await salon();
    await buy(s);
    const [cp] = await mine(s);
    const one = await useCut(s, cp!.id, 1, { staffId: s.staff[0] });
    expect([one.status, one.body.status, one.body.total, one.body.items[0].clientPackageId]).toEqual([201, "paid", "0.00", cp!.id]);
    expect((await mine(s))[0]!.left).toBe(4);

    // Four more on one sale, over two lines: fine; then none left.
    const four = await sell(s, {
      items: [
        { type: "service", refId: s.svc.cut, qty: 2, clientPackageId: cp!.id },
        { type: "service", refId: s.svc.cut, qty: 2, clientPackageId: cp!.id },
      ],
    });
    expect(four.status).toBe(201);
    expect((await mine(s))[0]).toMatchObject({ left: 0, status: "used_up" });
    expect(refusal(await useCut(s, cp!.id), "items.0.clientPackageId")).toEqual([400, "No sessions of this service left on this package"]);

    // A void gives the sessions back.
    await call(h, "POST", `/sales/${four.body.id}/void`, { token: s.token, body: { reason: "Wrong client" } });
    expect((await mine(s))[0]).toMatchObject({ left: 4, status: "active" });
    expect(refusal(await useCut(s, cp!.id, 5), "items.0.clientPackageId")).toEqual([400, "Only 4 left on this package"]);

    expect(refusal(await sell(s, { items: [{ type: "service", refId: s.svc.colour, clientPackageId: cp!.id }] }), "items.0.clientPackageId")).toEqual([400, "This package doesn't include this service"]);
    expect(refusal(await useCut(s, cp!.id, 1, { unitPrice: "10" }), "items.0.clientPackageId")).toEqual([400, "A session from a package has no price or discount"]);
    const other = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Bea" } });
    expect(refusal(await call(h, "POST", "/sales", { token: s.token, body: { clientId: other.body.id, items: [{ type: "service", refId: s.svc.cut, clientPackageId: cp!.id }] } }), "items.0.clientPackageId")).toEqual([404, "Package not found"]);
    await q("UPDATE client_packages SET expires_at = now() - interval '1 minute' WHERE id = $1", [cp!.id]);
    expect(refusal(await useCut(s, cp!.id), "items.0.clientPackageId")).toEqual([400, "This package has expired"]);
    expect((await mine(s))[0]!.status).toBe("expired");

    // A percent commission on a session from a package is nothing (the line is 0); the stylist's row still counts it.
    const line = await q("SELECT commission_amount FROM sale_items WHERE sale_id = $1", [one.body.id]);
    expect(line[0].commission_amount).toBe("0.00");
  });

  it("a package whose sessions have been used can't be given back; unused ones can, by refund or void", async () => {
    const s = await salon();
    const r = await buy(s, 2);
    const [a] = await mine(s);
    await useCut(s, a!.id);
    const all = await call(h, "POST", `/sales/${r.body.id}/refund`, { token: s.token, body: { reason: "Moving away" } });
    expect([all.status, all.body.error.code]).toEqual([409, "PACKAGE_USED"]);
    expect((await call(h, "GET", `/sales/${r.body.id}`, { token: s.token })).body.refunds).toEqual([]);
    expect((await call(h, "POST", `/sales/${r.body.id}/void`, { token: s.token, body: { reason: "Oops" } })).status).toBe(409);

    // One of the two given back: the unused one.
    const one = await call(h, "POST", `/sales/${r.body.id}/refund`, { token: s.token, body: { items: [{ itemId: r.body.items[0].id, qty: 1 }], reason: "Only needs one" } });
    expect([one.status, one.body.refunded]).toEqual([200, "2260.00"]);
    const after = await mine(s);
    // The used one stays; the other is given back.
    expect(after.find((p) => p.id === a!.id)!.status).toBe("active");
    expect(after.filter((p) => p.id !== a!.id).map((p) => p.status)).toEqual(["refunded"]);

    const fresh = await buy(s);
    await call(h, "POST", `/sales/${fresh.body.id}/void`, { token: s.token, body: { reason: "Wrong client" } });
    expect((await mine(s))[0]!.status).toBe("refunded");
  });

  it("a stylist doesn't see clients' packages; another salon sees none of it", async () => {
    const s = await salon();
    await buy(s);
    const [cp] = await mine(s);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", `/clients/${s.client}/packages`, { token: stylist.token })).status).toBe(403);
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/packages/${s.pkg}` },
      { method: "PATCH", url: `/packages/${s.pkg}`, body: { name: "Mine" } },
      { method: "DELETE", url: `/packages/${s.pkg}` },
      { method: "GET", url: `/clients/${s.client}/packages` },
    ]);
    expect((await call(h, "GET", "/packages", { token: outsider.token })).body.data).toEqual([]);
    const other = await salonIn(h);
    const theirs = await call(h, "POST", "/clients", { token: other.token, body: { firstName: "Zed" } });
    const r = await call(h, "POST", "/sales", { token: other.token, body: { clientId: theirs.body.id, items: [{ type: "service", refId: other.svc.cut, clientPackageId: cp!.id }] } });
    expect(refusal(r, "items.0.clientPackageId")).toEqual([404, "Package not found"]);
    expect((await mine(s))[0]!.left).toBe(5);
  });
});
