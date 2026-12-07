// Phase 9 stocktake (PLAN.md §2H "stock-take", review log #36): a count writes down what the books say for every
// active product (or one category's) at a branch; counts are entered and changed while it's open; completing it
// moves each counted product by what the count found against the books at the start (so stock used or sold while
// counting still comes off); products not counted are left alone. One open count per branch; a closed one can't
// change. The front desk reads, owners and managers count; another salon sees none of it.
import { type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const T = "/inventory/stocktakes";
type Res = {
  status: number;
  body: { error: { message: string; fields?: Record<string, string[]> } };
};
const refusal = (r: Res, field?: string) => [
  r.status,
  (field && r.body.error.fields?.[field]?.[0]) || r.body.error.message,
];
const product = async (s: Salon, name: string, body: Record<string, unknown> = {}) => {
  const r = await call(h, "POST", "/inventory/products", {
    token: s.token,
    body: { name, sellPrice: "20", ...body },
  });
  if (r.status !== 201) throw new Error(`product: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string };
};
const stock = async (s: Salon, id: string) =>
  (await call(h, "GET", `/inventory/products/${id}`, { token: s.token })).body.stockAllBranches;
type Line = { id: string; product: { name: string }; expected: string; counted: string | null };
const line = (take: { items: Line[] }, name: string) =>
  take.items.find((i) => i.product.name === name)!;

describe("stocktake", () => {
  it("the books at the start; counts entered and changed; completing puts right only what was counted", async () => {
    const s = await salonIn(h, { timezone: "America/Toronto" });
    const oil = await product(s, "Argan oil", { costPrice: "8", openingStock: "10" });
    const sham = await product(s, "Shampoo", { costPrice: "4.50", openingStock: "6" });
    const spray = await product(s, "Spray", { openingStock: "3" });
    const off = await product(s, "Old serum", { openingStock: "2" });
    await call(h, "PATCH", `/inventory/products/${off.id}`, {
      token: s.token,
      body: { isActive: false },
    });

    const take = (await call(h, "POST", T, { token: s.token, body: {} })).body;
    expect(take).toMatchObject({
      status: "open",
      lines: 3,
      counted: 0,
      differences: 0,
      value: "0.00",
      completedAt: null,
    });
    expect(take.items.map((i: Line) => [i.product.name, i.expected, i.counted])).toEqual([
      ["Argan oil", "10", null],
      ["Shampoo", "6", null],
      ["Spray", "3", null],
    ]);
    // One open count per branch.
    expect(refusal(await call(h, "POST", T, { token: s.token, body: {} }))).toEqual([
      409,
      expect.stringMatching(/^A count is open at .+ already: finish or cancel it first$/),
    ]);
    // Nothing counted yet: nothing to complete.
    expect(refusal(await call(h, "POST", `${T}/${take.id}/complete`, { token: s.token }))).toEqual([
      400,
      "Count at least one product first",
    ]);

    // The shelf: 7 oil (3 short), 6 shampoo (right), spray not counted yet; then oil recounted as 8.
    let now = await call(h, "PATCH", `${T}/${take.id}`, {
      token: s.token,
      body: {
        items: [
          { itemId: line(take, "Argan oil").id, counted: "7" },
          { itemId: line(take, "Shampoo").id, counted: "6" },
        ],
      },
    });
    expect(now.body).toMatchObject({ counted: 2, differences: 1, value: "-24.00" });
    now = await call(h, "PATCH", `${T}/${take.id}`, {
      token: s.token,
      body: { items: [{ itemId: line(take, "Argan oil").id, counted: "8" }] },
    });
    expect(line(now.body, "Argan oil")).toMatchObject({
      counted: "8",
      difference: "-2",
      value: "-16.00",
    });
    expect(
      refusal(
        await call(h, "PATCH", `${T}/${take.id}`, {
          token: s.token,
          body: { items: [{ itemId: line(take, "Spray").id, counted: "-1" }] },
        }),
        "items.0.counted",
      ),
    ).toEqual([400, "A number, up to 4 decimals"]);
    // A count taken back.
    now = await call(h, "PATCH", `${T}/${take.id}`, {
      token: s.token,
      body: { items: [{ itemId: line(take, "Spray").id, counted: "5" }] },
    });
    now = await call(h, "PATCH", `${T}/${take.id}`, {
      token: s.token,
      body: { items: [{ itemId: line(take, "Spray").id, counted: null }] },
    });
    expect(now.body.counted).toBe(2);

    // While counting, a bottle of oil is used: it still comes off after the count.
    await call(h, "POST", "/inventory/movements", {
      token: s.token,
      body: { productId: oil.id, kind: "use", qty: "1" },
    });
    expect(await stock(s, oil.id)).toBe("9");

    const done = await call(h, "POST", `${T}/${take.id}/complete`, { token: s.token });
    expect(done.body).toMatchObject({
      status: "completed",
      completedAt: expect.any(String),
      differences: 1,
      value: "-16.00",
    });
    expect(await stock(s, oil.id)).toBe("7"); // 10 - 2 short - 1 used
    expect(await stock(s, sham.id)).toBe("6");
    expect(await stock(s, spray.id)).toBe("3"); // not counted: left alone
    const ledger = (
      await call(h, "GET", `/inventory/products/${oil.id}/movements`, { token: s.token })
    ).body.data;
    expect(ledger[0]).toMatchObject({
      reason: "stocktake",
      qty: "-2",
      note: "Counted 8, the books said 10",
      ref: { type: "stocktake" },
    });
    expect(
      (await call(h, "GET", `/inventory/products/${sham.id}/movements`, { token: s.token })).body
        .data,
    ).toHaveLength(1);

    // Closed: no more counting, completing or cancelling; a new count can start.
    expect(
      refusal(
        await call(h, "PATCH", `${T}/${take.id}`, {
          token: s.token,
          body: { items: [{ itemId: line(take, "Spray").id, counted: "1" }] },
        }),
      ),
    ).toEqual([409, "This count is closed"]);
    expect(refusal(await call(h, "POST", `${T}/${take.id}/complete`, { token: s.token }))).toEqual([
      409,
      "This count is closed",
    ]);
    expect(refusal(await call(h, "POST", `${T}/${take.id}/cancel`, { token: s.token }))).toEqual([
      409,
      "This count is closed",
    ]);
    const next = await call(h, "POST", T, { token: s.token, body: {} });
    expect(line(next.body, "Argan oil").expected).toBe("7");
    const cancelled = await call(h, "POST", `${T}/${next.body.id}/cancel`, { token: s.token });
    expect(cancelled.body.status).toBe("cancelled");

    const list = (await call(h, "GET", T, { token: s.token })).body.data;
    expect(list.map((x: { status: string }) => x.status)).toEqual(["cancelled", "completed"]);
    expect(list[0].items).toBeUndefined();
    expect(
      (await call(h, "GET", `${T}?status=completed`, { token: s.token })).body.data,
    ).toHaveLength(1);
  });

  it("one category only; a category with nothing in it, or no products at all, has nothing to count", async () => {
    const s = await salonIn(h, { timezone: "America/Toronto" });
    expect(refusal(await call(h, "POST", T, { token: s.token, body: {} }))).toEqual([
      400,
      "No products to count",
    ]);
    const colour = (
      await call(h, "POST", "/inventory/categories", { token: s.token, body: { name: "Colour" } })
    ).body;
    const empty = (
      await call(h, "POST", "/inventory/categories", { token: s.token, body: { name: "Tools" } })
    ).body;
    await product(s, "Developer", { categoryId: colour.id, unit: "ml", openingStock: "900" });
    await product(s, "Shampoo", { openingStock: "4" });
    expect(
      refusal(await call(h, "POST", T, { token: s.token, body: { categoryId: empty.id } })),
    ).toEqual([400, "No products in this category to count"]);
    const take = (await call(h, "POST", T, { token: s.token, body: { categoryId: colour.id } }))
      .body;
    expect(take).toMatchObject({ category: { name: "Colour" }, lines: 1 });
    expect(take.items[0]).toMatchObject({
      product: { name: "Developer", unit: "ml" },
      expected: "900",
    });
    // A second branch has its own open count.
    const uptown = (
      await call(h, "POST", "/branches", {
        token: s.token,
        body: { name: "Uptown", timezone: "America/Toronto" },
      })
    ).body;
    const there = await call(h, "POST", T, { token: s.token, body: { branchId: uptown.id } });
    expect(there.status).toBe(201);
    expect(there.body.items.map((i: Line) => i.expected)).toEqual(["0", "0"]);
  });

  it("two people completing the same count at once: it moves stock once", async () => {
    const s = await salonIn(h, { timezone: "America/Toronto" });
    const oil = await product(s, "Argan oil", { openingStock: "10" });
    const take = (await call(h, "POST", T, { token: s.token, body: {} })).body;
    await call(h, "PATCH", `${T}/${take.id}`, {
      token: s.token,
      body: { items: [{ itemId: take.items[0].id, counted: "4" }] },
    });
    const rs = await Promise.all([
      call(h, "POST", `${T}/${take.id}/complete`, { token: s.token }),
      call(h, "POST", `${T}/${take.id}/complete`, { token: s.token }),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stock(s, oil.id)).toBe("4");
  });

  it("the front desk reads, owners and managers count, stylists see nothing; another salon gets 404", async () => {
    const s = await salonIn(h, { timezone: "America/Toronto" });
    await product(s, "Argan oil", { openingStock: "2" });
    const take = (await call(h, "POST", T, { token: s.token, body: {} })).body;
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", `${T}/${take.id}`, { token: desk.token })).status).toBe(200);
    expect(
      (
        await call(h, "PATCH", `${T}/${take.id}`, {
          token: desk.token,
          body: { items: [{ itemId: take.items[0].id, counted: "1" }] },
        })
      ).status,
    ).toBe(403);
    const manager = await joinAs(h, s.token, "manager");
    expect(
      (
        await call(h, "PATCH", `${T}/${take.id}`, {
          token: manager.token,
          body: { items: [{ itemId: take.items[0].id, counted: "1" }] },
        })
      ).status,
    ).toBe(200);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", T, { token: stylist.token })).status).toBe(403);

    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `${T}/${take.id}` },
      {
        method: "PATCH",
        url: `${T}/${take.id}`,
        body: { items: [{ itemId: take.items[0].id, counted: "9" }] },
      },
      { method: "POST", url: `${T}/${take.id}/complete` },
      { method: "POST", url: `${T}/${take.id}/cancel` },
    ]);
    expect((await call(h, "GET", T, { token: outsider.token })).body.data).toEqual([]);
  });
});
