// Phase 9 suppliers and purchase orders (PLAN.md §2H "Suppliers + purchase orders → receive stock", review log #35):
// a supplier's name is the salon's own once; an order is drafted (changed or deleted freely), sent, then received in
// parts onto the shelf of its branch at the line's cost (never more than is still to come), "received" once every line
// is in; cancelling keeps what came in. Two people receiving the same delivery count it once. The front desk reads,
// only owners and managers order and receive; another salon sees none of it.
import { type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const S = "/inventory/suppliers";
const PO = "/inventory/purchase-orders";
type Res = {
  status: number;
  body: { error: { message: string; fields?: Record<string, string[]> } };
};
const refusal = (r: Res, field?: string) => [
  r.status,
  (field && r.body.error.fields?.[field]?.[0]) || r.body.error.message,
];

async function salon() {
  return salonIn(h, { timezone: "America/Toronto" });
}
const product = async (s: Salon, name: string, body: Record<string, unknown> = {}) => {
  const r = await call(h, "POST", "/inventory/products", {
    token: s.token,
    body: { name, sellPrice: "20", ...body },
  });
  if (r.status !== 201) throw new Error(`product: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string };
};
const supplier = async (s: Salon, body: Record<string, unknown>) => {
  const r = await call(h, "POST", S, { token: s.token, body });
  if (r.status !== 201) throw new Error(`supplier: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string };
};
const stock = async (s: Salon, id: string) =>
  (await call(h, "GET", `/inventory/products/${id}`, { token: s.token })).body.stockAllBranches;

describe("suppliers", () => {
  it("a name once (any case); phone, email and tax number checked; deleting one leaves its products and orders", async () => {
    const s = await salon();
    const loreal = await supplier(s, {
      name: "L'Oréal Pro",
      phone: "+14165550142",
      email: "Orders@LOREAL.example",
      taxNumber: "123456789 RT0001",
      address: "1 King St W, Toronto",
    });
    expect(loreal).toMatchObject({
      name: "L'Oréal Pro",
      email: "orders@loreal.example",
      taxNumber: "123456789 RT0001",
      products: 0,
      openOrders: 0,
    });
    expect(
      refusal(await call(h, "POST", S, { token: s.token, body: { name: "l'oréal pro" } }), "name"),
    ).toEqual([409, "There's a supplier with this name"]);
    expect(
      refusal(
        await call(h, "POST", S, { token: s.token, body: { name: "X", email: "nope" } }),
        "email",
      ),
    ).toEqual([400, "Enter a valid email address"]);
    expect((await call(h, "POST", S, { token: s.token, body: { name: "  " } })).status).toBe(400);
    const wella = await supplier(s, { name: "Wella" });
    expect(
      refusal(
        await call(h, "PATCH", `${S}/${wella.id}`, {
          token: s.token,
          body: { name: "L'ORÉAL PRO" },
        }),
        "name",
      ),
    ).toEqual([409, "There's a supplier with this name"]);
    const renamed = await call(h, "PATCH", `${S}/${wella.id}`, {
      token: s.token,
      body: { name: "Wella Canada", phone: "" },
    });
    expect(renamed.body).toMatchObject({ name: "Wella Canada", phone: null });
    const audit = await q(
      "SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'supplier.update'",
      [wella.id],
    );
    expect(audit[0].diff).toMatchObject({ name: { from: "Wella", to: "Wella Canada" } });

    const list = await call(h, "GET", S, { token: s.token });
    expect(list.body.data.map((x: { name: string }) => x.name)).toEqual([
      "L'Oréal Pro",
      "Wella Canada",
    ]);

    // A product of Wella's loses its supplier when Wella goes; Wella's name is free again.
    const p = await product(s, "Shampoo");
    await q("UPDATE products SET supplier_id = $1 WHERE id = $2", [wella.id, p.id]);
    expect((await call(h, "DELETE", `${S}/${wella.id}`, { token: s.token })).status).toBe(204);
    expect((await q("SELECT supplier_id FROM products WHERE id = $1", [p.id]))[0].supplier_id).toBe(
      null,
    );
    expect(
      (await call(h, "POST", S, { token: s.token, body: { name: "Wella Canada" } })).status,
    ).toBe(201);
  });
});

describe("purchase orders", () => {
  it("drafted and changed, sent, received in parts at the line's cost, then received; the ledger names the order", async () => {
    const s = await salon();
    const sup = await supplier(s, { name: "Beauty Wholesale" });
    const oil = await product(s, "Argan oil", { openingStock: "2" });
    const dev = await product(s, "Developer", {
      unit: "ml",
      isRetail: false,
      isProfessional: true,
      sellPrice: "0",
    });

    // The order checks its lines before anything is saved.
    const bad = await call(h, "POST", PO, {
      token: s.token,
      body: { supplierId: sup.id, items: [] },
    });
    expect(refusal(bad, "items")).toEqual([400, "Add at least one product"]);
    const twice = await call(h, "POST", PO, {
      token: s.token,
      body: {
        supplierId: sup.id,
        items: [
          { productId: oil.id, qty: "1", unitCost: "10" },
          { productId: oil.id, qty: "2", unitCost: "10" },
        ],
      },
    });
    expect(refusal(twice, "items.1.productId")).toEqual([400, "Already on the order"]);
    const zero = await call(h, "POST", PO, {
      token: s.token,
      body: { supplierId: sup.id, items: [{ productId: oil.id, qty: "0", unitCost: "10" }] },
    });
    expect(refusal(zero, "items.0.qty")).toEqual([400, "More than 0"]);

    const created = await call(h, "POST", PO, {
      token: s.token,
      body: {
        supplierId: sup.id,
        expectedAt: "2026-12-14",
        note: "Leave at the back door",
        items: [
          { productId: oil.id, qty: "12", unitCost: "14.50" },
          { productId: dev.id, qty: "1000", unitCost: "0.015" },
        ],
      },
    });
    expect(refusal(created, "items.1.unitCost")).toEqual([400, "Up to 2 decimals"]);
    const po = (
      await call(h, "POST", PO, {
        token: s.token,
        body: {
          supplierId: sup.id,
          expectedAt: "2026-12-14",
          note: "Leave at the back door",
          items: [
            { productId: oil.id, qty: "12", unitCost: "14.50" },
            { productId: dev.id, qty: "1000", unitCost: "0.02" },
          ],
        },
      })
    ).body;
    expect(po).toMatchObject({
      number: "PO-000001",
      status: "draft",
      supplier: { name: "Beauty Wholesale" },
      expectedAt: "2026-12-14",
      note: "Leave at the back door",
      total: "194.00",
    });
    expect(
      po.items.map((i: { qty: string; received: string; left: string; total: string }) => [
        i.qty,
        i.received,
        i.left,
        i.total,
      ]),
    ).toEqual([
      ["12", "0", "12", "174.00"],
      ["1000", "0", "1000", "20.00"],
    ]);

    // A draft changes freely; it can't be received before it is sent.
    const changed = await call(h, "PATCH", `${PO}/${po.id}`, {
      token: s.token,
      body: {
        items: [
          { productId: oil.id, qty: "10", unitCost: "14.50" },
          { productId: dev.id, qty: "500", unitCost: "0.02" },
        ],
      },
    });
    expect(changed.body).toMatchObject({ total: "155.00" });
    const [l1, l2] = changed.body.items as { id: string }[];
    expect(
      refusal(
        await call(h, "POST", `${PO}/${po.id}/receive`, {
          token: s.token,
          body: { items: [{ itemId: l1!.id, qty: "1" }] },
        }),
      ),
    ).toEqual([409, "Send the order before receiving it"]);
    const sent = await call(h, "POST", `${PO}/${po.id}/order`, { token: s.token });
    expect(sent.body).toMatchObject({ status: "ordered", orderedAt: expect.any(String) });
    expect(refusal(await call(h, "POST", `${PO}/${po.id}/order`, { token: s.token }))).toEqual([
      409,
      "This order was sent already",
    ]);
    expect(
      refusal(await call(h, "PATCH", `${PO}/${po.id}`, { token: s.token, body: { note: "x" } })),
    ).toEqual([409, "Only a draft can be changed"]);
    expect(refusal(await call(h, "DELETE", `${PO}/${po.id}`, { token: s.token }))).toEqual([
      409,
      "Only a draft can be deleted: cancel the order instead",
    ]);

    // 6 of 10 bottles come first; more than is still to come is refused.
    const part = await call(h, "POST", `${PO}/${po.id}/receive`, {
      token: s.token,
      body: { items: [{ itemId: l1!.id, qty: "6" }], note: "Box 1 of 2" },
    });
    expect(part.body).toMatchObject({ status: "partial" });
    expect(part.body.items[0]).toMatchObject({ received: "6", left: "4" });
    expect(await stock(s, oil.id)).toBe("8");
    const over = await call(h, "POST", `${PO}/${po.id}/receive`, {
      token: s.token,
      body: { items: [{ itemId: l1!.id, qty: "5" }] },
    });
    expect(refusal(over, "items.0.qty")).toEqual([400, "Only 4 pcs left to receive"]);
    const dup = await call(h, "POST", `${PO}/${po.id}/receive`, {
      token: s.token,
      body: {
        items: [
          { itemId: l1!.id, qty: "1" },
          { itemId: l1!.id, qty: "1" },
        ],
      },
    });
    expect(refusal(dup, "items.1.itemId")).toEqual([400, "This line is here twice"]);
    expect(await stock(s, oil.id)).toBe("8"); // nothing of a refused receipt is kept

    const rest = await call(h, "POST", `${PO}/${po.id}/receive`, {
      token: s.token,
      body: {
        items: [
          { itemId: l1!.id, qty: "4" },
          { itemId: l2!.id, qty: "500" },
        ],
      },
    });
    expect(rest.body).toMatchObject({ status: "received", receivedAt: expect.any(String) });
    expect(await stock(s, oil.id)).toBe("12");
    expect(await stock(s, dev.id)).toBe("500");
    expect(
      refusal(
        await call(h, "POST", `${PO}/${po.id}/receive`, {
          token: s.token,
          body: { items: [{ itemId: l1!.id, qty: "1" }] },
        }),
      ),
    ).toEqual([409, "This order is closed"]);
    expect(refusal(await call(h, "POST", `${PO}/${po.id}/cancel`, { token: s.token }))).toEqual([
      409,
      "This order is closed",
    ]);

    const ledger = (
      await call(h, "GET", `/inventory/products/${oil.id}/movements`, { token: s.token })
    ).body.data;
    expect(
      ledger
        .slice(0, 2)
        .map((m: { reason: string; qty: string; unitCost: string; ref: { label: string } }) => [
          m.reason,
          m.qty,
          m.unitCost,
          m.ref.label,
        ]),
    ).toEqual([
      ["purchase", "4", "14.50", "PO-000001"],
      ["purchase", "6", "14.50", "PO-000001"],
    ]);
    expect(ledger[1].note).toBe("Box 1 of 2");

    // The list, newest first, filtered by status; numbers go on.
    const second = (
      await call(h, "POST", PO, {
        token: s.token,
        body: { supplierId: sup.id, items: [{ productId: oil.id, qty: "1", unitCost: "14" }] },
      })
    ).body;
    expect(second.number).toBe("PO-000002");
    const list = await call(h, "GET", PO, { token: s.token });
    expect(
      list.body.data.map((p: { number: string; status: string; lines: number }) => [
        p.number,
        p.status,
        p.lines,
      ]),
    ).toEqual([
      ["PO-000002", "draft", 1],
      ["PO-000001", "received", 2],
    ]);
    expect(
      (await call(h, "GET", `${PO}?status=received`, { token: s.token })).body.data,
    ).toHaveLength(1);
    expect((await call(h, "DELETE", `${PO}/${second.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "GET", `${PO}/${second.id}`, { token: s.token })).status).toBe(404);
  });

  it("cancelling keeps what came in; a supplier with an order still coming can't be deleted", async () => {
    const s = await salon();
    const sup = await supplier(s, { name: "Wella" });
    const oil = await product(s, "Argan oil");
    const po = (
      await call(h, "POST", PO, {
        token: s.token,
        body: { supplierId: sup.id, items: [{ productId: oil.id, qty: "5", unitCost: "9" }] },
      })
    ).body;
    await call(h, "POST", `${PO}/${po.id}/order`, { token: s.token });
    expect((await call(h, "GET", S, { token: s.token })).body.data[0].openOrders).toBe(1);
    expect(refusal(await call(h, "DELETE", `${S}/${sup.id}`, { token: s.token }))).toEqual([
      409,
      "An order to this supplier is still coming in: receive or cancel it first",
    ]);
    await call(h, "POST", `${PO}/${po.id}/receive`, {
      token: s.token,
      body: { items: [{ itemId: po.items[0].id, qty: "2" }] },
    });
    const cancelled = await call(h, "POST", `${PO}/${po.id}/cancel`, { token: s.token });
    expect(cancelled.body).toMatchObject({ status: "cancelled" });
    expect(cancelled.body.items[0]).toMatchObject({ received: "2", left: "3" });
    expect(await stock(s, oil.id)).toBe("2");
    expect((await call(h, "DELETE", `${S}/${sup.id}`, { token: s.token })).status).toBe(204);
    // The order keeps the supplier's name.
    expect(
      (await call(h, "GET", `${PO}/${po.id}`, { token: s.token })).body.supplier,
    ).toMatchObject({ name: "Wella" });
    // A deleted product or supplier can't go on a new order.
    const gone = await call(h, "POST", PO, {
      token: s.token,
      body: { supplierId: sup.id, items: [{ productId: oil.id, qty: "1", unitCost: "1" }] },
    });
    expect(refusal(gone, "supplierId")).toEqual([404, "Supplier not found"]);
    const sup2 = await supplier(s, { name: "Other" });
    await call(h, "DELETE", `/inventory/products/${oil.id}`, { token: s.token });
    const goneP = await call(h, "POST", PO, {
      token: s.token,
      body: { supplierId: sup2.id, items: [{ productId: oil.id, qty: "1", unitCost: "1" }] },
    });
    expect(refusal(goneP, "items.0.productId")).toEqual([404, "Product not found"]);
  });

  it("two people receiving the same delivery at once: it is counted once", async () => {
    const s = await salon();
    const sup = await supplier(s, { name: "Wella" });
    const oil = await product(s, "Argan oil");
    const po = (
      await call(h, "POST", PO, {
        token: s.token,
        body: { supplierId: sup.id, items: [{ productId: oil.id, qty: "5", unitCost: "9" }] },
      })
    ).body;
    await call(h, "POST", `${PO}/${po.id}/order`, { token: s.token });
    const body = { items: [{ itemId: po.items[0].id, qty: "5" }] };
    const rs = await Promise.all([
      call(h, "POST", `${PO}/${po.id}/receive`, { token: s.token, body }),
      call(h, "POST", `${PO}/${po.id}/receive`, { token: s.token, body }),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stock(s, oil.id)).toBe("5");
  });
});

describe("who orders", () => {
  it("the front desk reads, owners and managers order and receive, stylists see nothing; another salon gets 404", async () => {
    const s = await salon();
    const sup = await supplier(s, { name: "Wella" });
    const oil = await product(s, "Argan oil");
    const po = (
      await call(h, "POST", PO, {
        token: s.token,
        body: { supplierId: sup.id, items: [{ productId: oil.id, qty: "5", unitCost: "9" }] },
      })
    ).body;
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", S, { token: desk.token })).status).toBe(200);
    expect((await call(h, "GET", `${PO}/${po.id}`, { token: desk.token })).status).toBe(200);
    expect((await call(h, "POST", S, { token: desk.token, body: { name: "X" } })).status).toBe(403);
    expect((await call(h, "POST", `${PO}/${po.id}/order`, { token: desk.token })).status).toBe(403);
    const manager = await joinAs(h, s.token, "manager");
    expect((await call(h, "POST", `${PO}/${po.id}/order`, { token: manager.token })).status).toBe(
      200,
    );
    expect(
      (
        await call(h, "POST", `${PO}/${po.id}/receive`, {
          token: manager.token,
          body: { items: [{ itemId: po.items[0].id, qty: "5" }] },
        })
      ).status,
    ).toBe(200);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", PO, { token: stylist.token })).status).toBe(403);
    expect((await call(h, "GET", S, { token: stylist.token })).status).toBe(403);

    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `${PO}/${po.id}` },
      { method: "PATCH", url: `${PO}/${po.id}`, body: { note: "x" } },
      { method: "POST", url: `${PO}/${po.id}/cancel` },
      { method: "DELETE", url: `${PO}/${po.id}` },
      { method: "PATCH", url: `${S}/${sup.id}`, body: { name: "Mine" } },
      { method: "DELETE", url: `${S}/${sup.id}` },
    ]);
    const theirs = await supplier(outsider as unknown as Salon, { name: "Theirs" });
    const cross = await call(h, "POST", PO, {
      token: outsider.token,
      body: { supplierId: theirs.id, items: [{ productId: oil.id, qty: "1", unitCost: "1" }] },
    });
    expect(refusal(cross, "items.0.productId")).toEqual([404, "Product not found"]);
    expect((await call(h, "GET", PO, { token: outsider.token })).body.data).toEqual([]);
  });
});
