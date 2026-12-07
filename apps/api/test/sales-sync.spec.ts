// Phase 8 offline till (PLAN.md §2G "Offline POS", §9 "POST /sales/sync"): the till keeps a price book on the device
// and queues the sales it rings up while the internet is down; on sync each is made once (by the till's own id, however
// often it is sent), dated when it was rung up, priced at what the till showed and numbered now. One the server can't
// ring up is reported and the rest go on. The front desk (pos.sell) can sync, a stylist can't; another salon sees nothing.
import { randomUUID } from "node:crypto";
import { type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
/** An Ontario salon (13 % HST; a cut is 500) with a retail shampoo at 24 and a back-bar developer. */
async function salon() {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  const p = await call(h, "POST", "/tax-rates/presets", {
    token: s.token,
    body: { province: "ON" },
  });
  if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  const [shampoo] = await q(
    "INSERT INTO products (tenant_id, name, sell_price, barcode) VALUES ($1, 'Shampoo', 24, '400111') RETURNING id",
    [s.tenantId],
  );
  await q(
    "INSERT INTO products (tenant_id, name, sell_price, is_retail) VALUES ($1, 'Developer', 9, false)",
    [s.tenantId],
  );
  return { ...s, shampoo: shampoo.id as string };
}
type S = Salon & { shampoo: string };
const sync = (s: { token: string }, sales: unknown[]) =>
  call(h, "POST", "/sales/sync", { token: s.token, body: { sales } });
const offline = (
  sale: Record<string, unknown>,
  at = new Date(Date.now() - 3_600_000).toISOString(),
  offlineId = randomUUID(),
) => ({ offlineId, at, sale });
const cutSale = (s: S, over: Record<string, unknown> = {}) => ({
  items: [{ type: "service", refId: s.svc.cut, unitPrice: "500" }],
  payments: [{ method: "card", amount: "565" }],
  ...over,
});

describe("offline till", () => {
  it("the price book: active services (a stylist's own price) and retail products with their tax, and the stylists", async () => {
    const s = await salon();
    await call(h, "PATCH", `/services/${s.svc.yoga}`, {
      token: s.token,
      body: { isActive: false },
    });
    const r = await call(h, "GET", "/sales/price-book", { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      currency: "CAD",
      india: false,
      branch: { name: expect.any(String) },
    });
    const hst = { components: [{ code: "HST", name: "HST", rate: "13" }], inclusive: false };
    // The salon's starter menu is there too; these are the fixture's.
    const ours = new Set(Object.values(s.svc));
    expect(r.body.services.filter((v: { id: string }) => ours.has(v.id))).toEqual([
      { id: s.svc.cut, name: "Cut", price: "500.00", staffPrices: {}, ...hst },
      {
        id: s.svc.colour,
        name: "Colour",
        price: "2000.00",
        staffPrices: { [s.staff[1]!]: "2500.00" },
        ...hst,
      },
    ]);
    expect(r.body.products).toEqual([
      { id: s.shampoo, name: "Shampoo", price: "24.00", sku: null, barcode: "400111", ...hst },
    ]);
    expect(r.body.staff.map((x: { name: string }) => x.name)).toEqual(["Asha", "Bela"]);
  });

  it("each queued sale is made once, dated when it was rung up, numbered now; a resend gives back the first", async () => {
    const s = await salon();
    const first = await call(h, "POST", "/sales", { token: s.token, body: cutSale(s) });
    expect(first.body.invoiceNo).toBe("INV-000001");
    const rungAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const a = offline(
      cutSale(s, {
        items: [{ type: "service", refId: s.svc.colour, staffId: s.staff[1], unitPrice: "2500" }],
        payments: [{ method: "cash", amount: "3000" }],
      }),
      rungAt,
    );
    const b = offline({
      items: [{ type: "product", refId: s.shampoo, qty: 2, unitPrice: "24" }],
      tip: "5",
      payments: [{ method: "card", amount: "59.24" }],
    });
    const r = await sync(s, [a, b]);
    expect(r.status).toBe(200);
    expect(
      r.body.results.map(
        (x: {
          offlineId: string;
          status: string;
          sale: { invoiceNo: string; total: string; status: string };
        }) => [x.offlineId, x.status, x.sale.invoiceNo, x.sale.total, x.sale.status],
      ),
    ).toEqual([
      [a.offlineId, "created", "INV-000002", "2825.00", "paid"],
      [b.offlineId, "created", "INV-000003", "59.24", "paid"],
    ]);
    const made = r.body.results[0].sale;
    expect([made.createdAt, made.closedAt]).toEqual([rungAt, rungAt]);
    // The till's own prices are what the menu says: no price change on the record; the sale is marked offline.
    const [audit] = await q(
      "SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'sale.create'",
      [made.id],
    );
    expect(audit.diff).toMatchObject({ offline: true, at: rungAt });
    expect(audit.diff.priceChanges).toBeUndefined();

    // Sent again (the answer was lost): the same sales, no new ones.
    const again = await sync(s, [b, a]);
    expect(
      again.body.results.map((x: { status: string; sale: { id: string } }) => [
        x.status,
        x.sale.id,
      ]),
    ).toEqual([
      ["duplicate", r.body.results[1].sale.id],
      ["duplicate", made.id],
    ]);
    expect(
      (await q("SELECT count(*)::int AS n FROM sales WHERE tenant_id = $1", [s.tenantId]))[0].n,
    ).toBe(3);
  });

  it("the till's price stands when the menu changed meanwhile (on the record); a till clock ahead is now; too old is refused", async () => {
    const s = await salon();
    await call(h, "PATCH", `/services/${s.svc.cut}`, { token: s.token, body: { price: "550" } });
    const future = offline(cutSale(s), new Date(Date.now() + 86_400_000).toISOString());
    const old = offline(cutSale(s), new Date(Date.now() - 31 * 86_400_000).toISOString());
    const r = await sync(s, [future, old]);
    const [made, refused] = r.body.results;
    expect([made.status, made.sale.total, made.sale.paidTotal]).toEqual([
      "created",
      "565.00",
      "565.00",
    ]);
    expect(new Date(made.sale.createdAt).getTime()).toBeLessThanOrEqual(Date.now());
    const [audit] = await q(
      "SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'sale.create'",
      [made.sale.id],
    );
    expect(audit.diff.priceChanges).toEqual([{ name: "Cut", from: "550.00", to: "500.00" }]);
    expect(refused).toEqual({
      offlineId: old.offlineId,
      status: "failed",
      error: { code: "TOO_OLD", message: "Rung up more than 30 days ago: ring it up again" },
    });
  });

  it("one the server can't ring up is reported, the rest go on; the batch is checked", async () => {
    const s = await salon();
    await q("UPDATE products SET is_active = false WHERE id = $1", [s.shampoo]);
    const gone = offline({
      items: [{ type: "product", refId: s.shampoo, unitPrice: "24" }],
      payments: [{ method: "cash", amount: "30" }],
    });
    const short = offline(cutSale(s, { payments: [{ method: "card", amount: "600" }] }));
    const ok = offline(cutSale(s));
    const r = await sync(s, [gone, short, ok]);
    expect(
      r.body.results.map((x: { status: string; error?: { code: string; message: string } }) => [
        x.status,
        x.error?.message ?? null,
      ]),
    ).toEqual([
      ["failed", "Product not found"],
      ["failed", "More than the 565.00 due: only cash can be more (it gives change)"],
      ["created", null],
    ]);
    // A failed one can be sent again once put right; nothing was kept of it.
    expect(
      (
        await q("SELECT count(*)::int AS n FROM sales WHERE offline_client_id = $1", [
          short.offlineId,
        ])
      )[0].n,
    ).toBe(0);

    expect((await sync(s, [])).status).toBe(400);
    expect(
      (
        await sync(
          s,
          Array.from({ length: 51 }, () => ok),
        )
      ).status,
    ).toBe(400);
    expect((await sync(s, [{ ...ok, offlineId: "not-a-uuid" }])).status).toBe(400);
  });

  it("the front desk can sync, a stylist can't; another salon can't see or reach them", async () => {
    const s = await salon();
    const x = offline(cutSale(s));
    const stylist = await joinAs(h, s.token, "staff");
    expect((await sync(stylist, [x])).status).toBe(403);
    expect((await call(h, "GET", "/sales/price-book", { token: stylist.token })).status).toBe(403);
    const desk = await joinAs(h, s.token, "receptionist");
    const r = await sync(desk, [x]);
    expect(r.body.results[0].status).toBe("created");
    expect((await call(h, "GET", "/sales/price-book", { token: desk.token })).status).toBe(200);

    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/sales/${r.body.results[0].sale.id}` },
    ]);
    // The same till id sent by another salon: not theirs to see; it can't be made twice either.
    const theirs = await sync(outsider, [
      { ...x, sale: { items: [{ type: "service", refId: s.svc.cut }], payments: [] } },
    ]);
    expect(theirs.body.results[0].status).toBe("failed");
    expect(theirs.body.results[0].sale).toBeUndefined();
    const book = await call(h, "GET", "/sales/price-book", { token: outsider.token });
    expect(book.body.services.map((v: { id: string }) => v.id)).not.toContain(s.svc.cut);
  });
});
