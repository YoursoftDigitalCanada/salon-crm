// Phase 9 low-stock alerts (PLAN.md §2H "Low-stock alerts", §5.8, acceptance #8; review log #37): when a movement
// takes an active product at a branch from above its low-stock level to at or below it, the owners and managers get a
// bell notification and an email; falling further doesn't alert again until it has been above. Whatever moves the
// stock (by hand, a count, a sale) alerts the same way, and alerts of one change go out in one email. A level of 0 or
// an inactive product never alerts. Each person sees only their own bell, in their own salon.
import { salonIn } from "./booking-fixtures";
import {
  call,
  type Harness,
  joinAs,
  lastMail,
  openHarness,
  register,
  uniqueEmail,
  waitForMail,
} from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

type Note = { id: string; type: string; title: string; body: string; link: string; read: boolean };
const bell = async (token: string) =>
  (await call(h, "GET", "/notifications", { token })).body as { unread: number; data: Note[] };
/** The job runs just after the change commits: wait until the bell has `n` notifications. */
async function waitBell(token: string, n: number) {
  for (let i = 0; i < 100; i++) {
    const b = await bell(token);
    if (b.data.length >= n) return b;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`the bell never got ${n} notifications`);
}
const settle = () => new Promise((r) => setTimeout(r, 1500));

async function salon() {
  const email = uniqueEmail("owner");
  const s = await salonIn(h, { timezone: "America/Toronto", email });
  const product = async (name: string, body: Record<string, unknown>) =>
    (
      await call(h, "POST", "/inventory/products", {
        token: s.token,
        body: { name, sellPrice: "20", ...body },
      })
    ).body as {
      id: string;
    };
  const move = (body: Record<string, unknown>) =>
    call(h, "POST", "/inventory/movements", { token: s.token, body });
  return { ...s, email, product, move };
}

describe("low-stock alerts", () => {
  it("crossing to the level alerts owners and managers once, by bell and email; again only after it was above", async () => {
    const s = await salon();
    const manager = await joinAs(h, s.token, "manager");
    const desk = await joinAs(h, s.token, "receptionist");
    const oil = await s.product("Argan oil", { lowStockThreshold: 5, openingStock: "8" });

    await s.move({ productId: oil.id, kind: "use", qty: "2" }); // 6: above
    await settle();
    expect((await bell(s.token)).data).toEqual([]);

    await s.move({ productId: oil.id, kind: "use", qty: "2" }); // 4: crossed
    const b = await waitBell(s.token, 1);
    expect(b.unread).toBe(1);
    expect(b.data[0]).toMatchObject({
      type: "low_stock",
      title: "Argan oil is running low",
      body: expect.stringMatching(/^4 pcs left at .+ \(low at 5\)$/),
      link: `/inventory/${oil.id}`,
      read: false,
    });
    expect((await waitBell(manager.token, 1)).data[0]!.title).toBe("Argan oil is running low");
    const mail = await waitForMail(h, s.email, "low_stock");
    expect(mail.subject).toMatch(/^Argan oil is running low at /);
    expect(mail.link).toMatch(/\/inventory\/orders$/);
    await waitForMail(h, manager.email, "low_stock");
    expect(await lastMail(h, desk.email, "low_stock")).toBeNull();
    expect((await bell(desk.token)).data).toEqual([]);

    // Lower still: no second alert. Back above, then down again: a new one.
    await s.move({ productId: oil.id, kind: "use", qty: "1" });
    await settle();
    expect((await bell(s.token)).data).toHaveLength(1);
    await s.move({ productId: oil.id, kind: "receive", qty: "10" }); // 13
    await s.move({ productId: oil.id, kind: "adjust", qty: "5" }); // counted 5: at the level
    const again = await waitBell(s.token, 2);
    expect(again.data[0]!.body).toMatch(/^5 pcs left at /);

    // Read one, then all.
    await call(h, "POST", "/notifications/read", {
      token: s.token,
      body: { ids: [again.data[0]!.id] },
    });
    expect((await bell(s.token)).unread).toBe(1);
    await call(h, "POST", "/notifications/read", { token: s.token, body: {} });
    const read = await bell(s.token);
    expect(read.unread).toBe(0);
    expect(read.data.every((n) => n.read)).toBe(true);
    expect((await bell(manager.token)).unread).toBe(2); // the manager's own are still unread
  });

  it("a count that takes two products low sends one email naming both; level 0 or inactive never alerts", async () => {
    const s = await salon();
    await s.product("Argan oil", { lowStockThreshold: 3, openingStock: "10" });
    await s.product("Shampoo", { lowStockThreshold: 2, openingStock: "6" });
    await s.product("Spray", { lowStockThreshold: 0, openingStock: "4" });
    const off = await s.product("Old serum", { lowStockThreshold: 5, openingStock: "9" });
    await call(h, "PATCH", `/inventory/products/${off.id}`, {
      token: s.token,
      body: { isActive: false },
    });

    const take = (await call(h, "POST", "/inventory/stocktakes", { token: s.token, body: {} }))
      .body as {
      id: string;
      items: { id: string; product: { name: string } }[];
    };
    const line = (name: string) => take.items.find((i) => i.product.name === name)!.id;
    await call(h, "PATCH", `/inventory/stocktakes/${take.id}`, {
      token: s.token,
      body: {
        items: [
          { itemId: line("Argan oil"), counted: "2" },
          { itemId: line("Shampoo"), counted: "1" },
          { itemId: line("Spray"), counted: "0" },
        ],
      },
    });
    await call(h, "POST", `/inventory/stocktakes/${take.id}/complete`, { token: s.token });
    const b = await waitBell(s.token, 2);
    expect(b.data.map((n) => n.title).sort()).toEqual([
      "Argan oil is running low",
      "Shampoo is running low",
    ]);
    const mail = await waitForMail(h, s.email, "low_stock");
    expect(mail.subject).toMatch(/^2 products are running low at /);

    // Spray (level 0) was counted down to 0 above without an alert; the inactive product never alerts either.
    await call(h, "POST", "/inventory/movements", {
      token: s.token,
      body: { productId: off.id, kind: "use", qty: "9" },
    });
    await settle();
    expect((await bell(s.token)).data).toHaveLength(2);
  });

  it("a sale at the till that takes a product low alerts too", async () => {
    const s = await salon();
    const oil = await s.product("Argan oil", { lowStockThreshold: 1, openingStock: "2" });
    const sale = await call(h, "POST", "/sales", {
      token: s.token,
      body: {
        items: [{ type: "product", refId: oil.id, qty: 1 }],
        payments: [{ method: "cash", amount: "100" }],
      },
    });
    expect(sale.status).toBe(201);
    const b = await waitBell(s.token, 1);
    expect(b.data[0]!.body).toMatch(/^1 pcs left at /);
  });

  it("the bell is mine, in my salon", async () => {
    const s = await salon();
    const oil = await s.product("Argan oil", { lowStockThreshold: 5, openingStock: "6" });
    await s.move({ productId: oil.id, kind: "use", qty: "1" });
    const mine = await waitBell(s.token, 1);
    const outsider = await register(h);
    expect((await bell(outsider.token)).data).toEqual([]);
    await call(h, "POST", "/notifications/read", {
      token: outsider.token,
      body: { ids: [mine.data[0]!.id] },
    });
    expect((await bell(s.token)).unread).toBe(1);
    expect((await call(h, "GET", "/notifications")).status).toBe(401);
  });
});
