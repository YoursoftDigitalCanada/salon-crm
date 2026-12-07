// Phase 9 inventory (PLAN.md §2H, §5.8): products (SKU and barcode the salon's own once, a category, tax, retail or
// professional use) with their stock per branch from a ledger of movements; stock in and out by hand (received with
// its cost, used in the salon, counted, moved to another branch; never taking out more than is there); sales take
// their products off the shelf once paid, a refund "back on the shelf" and a void put them back (acceptance #6). The
// front desk sees stock, only owners and managers change it; another salon sees none of it.
import { type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const P = "/inventory/products";
async function salon() {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  const p = await call(h, "POST", "/tax-rates/presets", {
    token: s.token,
    body: { province: "ON" },
  });
  if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  return s;
}
const make = async (s: Salon, body: Record<string, unknown>) => {
  const r = await call(h, "POST", P, { token: s.token, body: { sellPrice: "24", ...body } });
  if (r.status !== 201) throw new Error(`product: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const move = (s: { token: string }, body: Record<string, unknown>) =>
  call(h, "POST", "/inventory/movements", { token: s.token, body });
const stockOf = async (s: Salon, id: string) =>
  (await call(h, "GET", `${P}/${id}`, { token: s.token })).body.stock.map(
    (x: { branchName: string; qty: string; status: string }) => [x.branchName, x.qty, x.status],
  );
const refusal = (
  r: { status: number; body: { error: { message: string; fields?: Record<string, string[]> } } },
  field: string,
) => [r.status, r.body.error.fields?.[field]?.[0] ?? r.body.error.message];

describe("products", () => {
  it("made with stock on the shelf; SKU and barcode the salon's own once; listed with stock, low and out", async () => {
    const s = await salon();
    const cat = (
      await call(h, "POST", "/inventory/categories", {
        token: s.token,
        body: { name: "Hair care" },
      })
    ).body;
    const argan = await make(s, {
      name: "Argan oil",
      brand: "Moroccan Co",
      sku: "AO-100",
      barcode: "0123456789012",
      unit: "bottle",
      costPrice: "14.50",
      sellPrice: "35",
      lowStockThreshold: 3,
      categoryId: cat.id,
      openingStock: "10",
    });
    expect(argan).toMatchObject({
      name: "Argan oil",
      unit: "bottle",
      costPrice: "14.50",
      sellPrice: "35.00",
      isRetail: true,
      isProfessional: false,
      isActive: true,
      category: { name: "Hair care" },
      stockAllBranches: "10",
    });
    expect(argan.stock).toEqual([
      { branchId: expect.any(String), branchName: expect.any(String), qty: "10", status: "ok" },
    ]);
    // A professional product counted in ml; a Hindi name; none on the shelf.
    const dev = await make(s, {
      name: "डेवलपर 6%",
      unit: "ml",
      sellPrice: "0",
      isRetail: false,
      isProfessional: true,
      lowStockThreshold: 500,
    });
    expect(dev.stockAllBranches).toBe("0");
    const low = await make(s, { name: "Serum", lowStockThreshold: 5, openingStock: "4.5" });

    expect(
      refusal(
        await call(h, "POST", P, {
          token: s.token,
          body: { name: "Copy", sellPrice: "1", sku: "AO-100" },
        }),
        "sku",
      ),
    ).toEqual([409, "Another product has this SKU"]);
    expect(
      refusal(
        await call(h, "POST", P, {
          token: s.token,
          body: { name: "Copy", sellPrice: "1", barcode: "0123456789012" },
        }),
        "barcode",
      ),
    ).toEqual([409, "Another product has this barcode"]);
    expect(
      refusal(
        await call(h, "PATCH", `${P}/${dev.id}`, { token: s.token, body: { sku: "AO-100" } }),
        "sku",
      ),
    ).toEqual([409, "Another product has this SKU"]);
    expect(
      refusal(
        await call(h, "POST", P, { token: s.token, body: { name: "", sellPrice: "x" } }),
        "name",
      ),
    ).toEqual([400, "Required"]);
    expect(
      refusal(
        await call(h, "POST", P, {
          token: s.token,
          body: { name: "X", sellPrice: "1", categoryId: "4b9e0c47-5a8e-4f2a-9c1e-2d6f3b7a8c10" },
        }),
        "categoryId",
      ),
    ).toEqual([404, "Category not found"]);

    const list = async (query = "") =>
      (await call(h, "GET", `${P}${query}`, { token: s.token })).body;
    // In name order as the database sorts it (its collation puts the Devanagari name first).
    expect(
      (await list()).data.map((p: { name: string; stock: string; status: string }) => [
        p.name,
        p.stock,
        p.status,
      ]),
    ).toEqual([
      ["डेवलपर 6%", "0", "out"],
      ["Argan oil", "10", "ok"],
      ["Serum", "4.5", "low"],
    ]);
    expect((await list("?stock=low")).data.map((p: { name: string }) => p.name)).toEqual(["Serum"]);
    expect((await list("?stock=out")).data.map((p: { name: string }) => p.name)).toEqual([
      "डेवलपर 6%",
    ]);
    expect((await list("?q=0123456789012")).data.map((p: { name: string }) => p.name)).toEqual([
      "Argan oil",
    ]);
    expect((await list("?q=moroccan")).data.map((p: { name: string }) => p.name)).toEqual([
      "Argan oil",
    ]);
    expect((await list(`?categoryId=${cat.id}`)).total).toBe(1);

    // A change is on the record with what it was; a deleted product leaves the lists and the till, its SKU free again.
    const ch = await call(h, "PATCH", `${P}/${argan.id}`, {
      token: s.token,
      body: { sellPrice: "38", isActive: false },
    });
    expect([ch.status, ch.body.sellPrice, ch.body.isActive]).toEqual([200, "38.00", false]);
    const [audit] = await q(
      "SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'product.update'",
      [argan.id],
    );
    expect(audit.diff).toEqual({
      sellPrice: { from: "35.00", to: "38.00" },
      isActive: { from: true, to: false },
    });
    expect((await list("?status=inactive")).data.map((p: { name: string }) => p.name)).toEqual([
      "Argan oil",
    ]);
    expect((await call(h, "DELETE", `${P}/${low.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "GET", `${P}/${low.id}`, { token: s.token })).status).toBe(404);
    expect((await call(h, "GET", "/products?q=serum", { token: s.token })).body.data).toEqual([]);
    await call(h, "DELETE", `${P}/${argan.id}`, { token: s.token });
    expect(
      (
        await call(h, "POST", P, {
          token: s.token,
          body: { name: "Argan oil 2", sellPrice: "1", sku: "AO-100" },
        })
      ).status,
    ).toBe(201);
  });

  it("categories: a name once (any case); deleting one leaves its products without it", async () => {
    const s = await salon();
    const c = (
      await call(h, "POST", "/inventory/categories", { token: s.token, body: { name: "Colour" } })
    ).body;
    expect(
      refusal(
        await call(h, "POST", "/inventory/categories", {
          token: s.token,
          body: { name: " colour " },
        }),
        "name",
      ),
    ).toEqual([409, "There's a category with this name"]);
    const p = await make(s, { name: "Toner", categoryId: c.id });
    expect((await call(h, "GET", "/inventory/categories", { token: s.token })).body.data).toEqual([
      { id: c.id, name: "Colour", products: 1 },
    ]);
    expect(
      (
        await call(h, "PATCH", `/inventory/categories/${c.id}`, {
          token: s.token,
          body: { name: "Colours" },
        })
      ).body.name,
    ).toBe("Colours");
    expect(
      (await call(h, "DELETE", `/inventory/categories/${c.id}`, { token: s.token })).status,
    ).toBe(204);
    expect((await call(h, "GET", `${P}/${p.id}`, { token: s.token })).body.category).toBeNull();
    expect(
      (await call(h, "POST", "/inventory/categories", { token: s.token, body: { name: "Colour" } }))
        .status,
    ).toBe(201);
  });
});

describe("stock by hand", () => {
  it("received, used, counted and moved to another branch; never more out than there is; the ledger says it all", async () => {
    const s = await salon();
    const main = (await call(h, "GET", "/branches", { token: s.token })).body.data[0];
    const york = (
      await call(h, "POST", "/branches", {
        token: s.token,
        body: { name: "Yorkville", timezone: "America/Toronto" },
      })
    ).body;
    const p = await make(s, { name: "Shampoo", unit: "bottle", lowStockThreshold: 2 });

    expect(
      (
        await move(s, {
          productId: p.id,
          kind: "receive",
          qty: "12",
          unitCost: "9.80",
          note: "Delivery 41",
        })
      ).status,
    ).toBe(201);
    expect(refusal(await move(s, { productId: p.id, kind: "use", qty: "13" }), "qty")).toEqual([
      400,
      `Only 12 bottle in stock at ${main.name}`,
    ]);
    expect((await move(s, { productId: p.id, kind: "use", qty: "2" })).body.stockAllBranches).toBe(
      "10",
    );
    expect(refusal(await move(s, { productId: p.id, kind: "adjust", qty: "10" }), "qty")).toEqual([
      400,
      "10 bottle in stock already",
    ]);
    expect((await move(s, { productId: p.id, kind: "adjust", qty: "9" })).status).toBe(201);
    expect(
      refusal(
        await move(s, { productId: p.id, kind: "transfer", qty: "10", toBranchId: york.id }),
        "qty",
      ),
    ).toEqual([400, `Only 9 bottle in stock at ${main.name}`]);
    expect(
      refusal(
        await move(s, { productId: p.id, kind: "transfer", qty: "1", toBranchId: main.id }),
        "toBranchId",
      ),
    ).toEqual([400, "Another branch than the one it's in"]);
    expect(
      (await move(s, { productId: p.id, kind: "transfer", qty: "7", toBranchId: york.id })).status,
    ).toBe(201);
    expect(await stockOf(s, p.id)).toEqual([
      [main.name, "2", "low"],
      ["Yorkville", "7", "ok"],
    ]);
    expect(
      refusal(await move(s, { productId: p.id, kind: "use", qty: "8", branchId: york.id }), "qty"),
    ).toEqual([400, "Only 7 bottle in stock at Yorkville"]);

    const page1 = (await call(h, "GET", `${P}/${p.id}/movements?limit=3`, { token: s.token })).body;
    expect(
      page1.data.map((m: { reason: string; qty: string; branch: { name: string } }) => [
        m.reason,
        m.qty,
        m.branch.name,
      ]),
    ).toEqual([
      ["transfer_in", "7", "Yorkville"],
      ["transfer_out", "-7", main.name],
      ["adjustment", "-1", main.name],
    ]);
    const page2 = (
      await call(h, "GET", `${P}/${p.id}/movements?limit=3&before=${page1.next}`, {
        token: s.token,
      })
    ).body;
    expect(
      page2.data.map(
        (m: {
          reason: string;
          qty: string;
          unitCost: string | null;
          note: string | null;
          by: string | null;
        }) => [m.reason, m.qty, m.unitCost, m.note, Boolean(m.by)],
      ),
    ).toEqual([
      ["internal_use", "-2", null, null, true],
      ["purchase", "12", "9.80", "Delivery 41", true],
    ]);
    expect(page2.next).toBeNull();
    const audit = await q(
      "SELECT action FROM audit_logs WHERE entity_id = $1 AND action LIKE 'stock.%' ORDER BY created_at",
      [p.id],
    );
    expect(audit.map((x: { action: string }) => x.action)).toEqual([
      "stock.receive",
      "stock.use",
      "stock.adjust",
      "stock.transfer",
    ]);
  });

  it("two people taking the last ones at once: one gets them, the other is told", async () => {
    const s = await salon();
    const p = await make(s, { name: "Wax", openingStock: "3" });
    const rs = await Promise.all([
      move(s, { productId: p.id, kind: "use", qty: "2" }),
      move(s, { productId: p.id, kind: "use", qty: "2" }),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 400]);
    expect(await stockOf(s, p.id)).toEqual([[expect.any(String), "1", "ok"]]);
  });
});

describe("sales move stock", () => {
  const sell = (s: Salon, body: Record<string, unknown>) =>
    call(h, "POST", "/sales", { token: s.token, body });

  it("paid: off the shelf; refund back on the shelf or not; a void puts it all back; a sale never waits for stock", async () => {
    const s = await salon();
    const p = await make(s, { name: "Shampoo", openingStock: "5", lowStockThreshold: 2 });
    const item = (qty: number) => ({ type: "product", refId: p.id, qty });
    // Open: still on the shelf. Paid: off.
    const open = await sell(s, { items: [item(2)] });
    expect(await stockOf(s, p.id)).toEqual([[expect.any(String), "5", "ok"]]);
    await call(h, "POST", `/sales/${open.body.id}/payments`, {
      token: s.token,
      body: { payments: [{ method: "cash", amount: "60" }] },
    });
    expect(await stockOf(s, p.id)).toEqual([[expect.any(String), "3", "ok"]]);

    // Refund one back on the shelf, then one that isn't (opened): only the first comes back.
    const lineId = (await call(h, "GET", `/sales/${open.body.id}`, { token: s.token })).body
      .items[0].id;
    await call(h, "POST", `/sales/${open.body.id}/refund`, {
      token: s.token,
      body: { items: [{ itemId: lineId, qty: 1 }], restock: true, reason: "Unopened" },
    });
    expect(await stockOf(s, p.id)).toEqual([[expect.any(String), "4", "ok"]]);
    await call(h, "POST", `/sales/${open.body.id}/refund`, {
      token: s.token,
      body: { items: [{ itemId: lineId, qty: 1 }], restock: false, reason: "Opened" },
    });
    expect(await stockOf(s, p.id)).toEqual([[expect.any(String), "4", "ok"]]);

    // More than is on the shelf still sells (the count was off): stock goes below 0 and shows out.
    const big = await sell(s, {
      items: [item(6)],
      payments: [{ method: "card", amount: "162.72" }],
    });
    expect(big.status).toBe(201);
    expect(await stockOf(s, p.id)).toEqual([[expect.any(String), "-2", "out"]]);
    // A void puts it all back.
    await call(h, "POST", `/sales/${big.body.id}/void`, {
      token: s.token,
      body: { reason: "Wrong product" },
    });
    expect(await stockOf(s, p.id)).toEqual([[expect.any(String), "4", "ok"]]);

    const ledger = (await call(h, "GET", `${P}/${p.id}/movements`, { token: s.token })).body.data;
    expect(
      ledger.map(
        (m: {
          reason: string;
          qty: string;
          ref: { type: string; label: string | null } | null;
        }) => [m.reason, m.qty, m.ref?.label ?? null],
      ),
    ).toEqual([
      ["return", "6", big.body.invoiceNo],
      ["sale", "-6", big.body.invoiceNo],
      ["return", "1", "INV-000001"],
      ["sale", "-2", "INV-000001"],
      ["adjustment", "5", null],
    ]);
  });

  it("a salon with inventory off doesn't count stock", async () => {
    const s = await salon();
    const p = await make(s, { name: "Gel", openingStock: "5" });
    await q("UPDATE tenants SET enabled_modules = '{bookings,crm,pos}' WHERE id = $1", [
      s.tenantId,
    ]);
    expect(
      (
        await sell(s, {
          items: [{ type: "product", refId: p.id }],
          payments: [{ method: "cash", amount: "30" }],
        })
      ).status,
    ).toBe(201);
    expect(
      (await q("SELECT qty::text FROM stock_levels WHERE product_id = $1", [p.id]))[0].qty,
    ).toBe("5.0000");
  });
});

describe("who sees and changes stock", () => {
  it("the front desk sees it, only owners and managers change it, stylists don't see it; another salon gets 404", async () => {
    const s = await salon();
    const p = await make(s, { name: "Spray", openingStock: "2" });
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", P, { token: desk.token })).status).toBe(200);
    expect((await call(h, "GET", `${P}/${p.id}/movements`, { token: desk.token })).status).toBe(
      200,
    );
    expect(
      (await call(h, "POST", P, { token: desk.token, body: { name: "X", sellPrice: "1" } })).status,
    ).toBe(403);
    expect((await move(desk, { productId: p.id, kind: "use", qty: "1" })).status).toBe(403);
    const manager = await joinAs(h, s.token, "manager");
    expect((await move(manager, { productId: p.id, kind: "use", qty: "1" })).status).toBe(201);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", P, { token: stylist.token })).status).toBe(403);
    expect((await call(h, "GET", P)).status).toBe(401);

    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `${P}/${p.id}` },
      { method: "PATCH", url: `${P}/${p.id}`, body: { name: "Mine" } },
      { method: "DELETE", url: `${P}/${p.id}` },
      { method: "GET", url: `${P}/${p.id}/movements` },
    ]);
    expect(
      refusal(await move(outsider, { productId: p.id, kind: "receive", qty: "1" }), "productId"),
    ).toEqual([404, "Product not found"]);
    expect((await call(h, "GET", P, { token: outsider.token })).body.data).toEqual([]);
    expect(await stockOf(s, p.id)).toEqual([[expect.any(String), "1", "ok"]]);
  });
});
