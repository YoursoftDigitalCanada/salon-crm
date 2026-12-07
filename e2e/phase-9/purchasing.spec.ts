// Phase 9 suppliers and purchase orders (PLAN.md §2H "Suppliers + purchase orders → receive stock", review log #35):
// the owner adds a supplier (checked as typed, a duplicate name refused), drafts an order with two products (the cost
// filled in from the product, the total worked out), sends it, receives part of the delivery, is refused receiving
// more than is still to come, receives the rest; the stock and the product's history show it. A draft is deleted, an
// order sent is cancelled keeping what came in. The front desk sees orders but can't order or receive.
import { expect, type Browser, type Page, test } from "@playwright/test";
import { API, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function salon(page: Page) {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
  const call = async <T = { id: string }>(url: string, data?: unknown, method = "post"): Promise<T> => {
    const r = await page.request.fetch(`${API}${url}`, { method, headers, data });
    expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
    return (await r.json()) as T;
  };
  return { ...o, call };
}
type Salon = Awaited<ReturnType<typeof salon>>;

async function join(page: Page, browser: Browser, s: Salon, role: string): Promise<Page> {
  const email = uniqueEmail(role);
  await s.call("/invitations", { email, role });
  let link = "";
  for (let i = 0; i < 100 && !link; i++) {
    const m = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}&kind=invitation`)).json()).data[0];
    if (m) link = m.link as string;
    else await new Promise((r) => setTimeout(r, 25));
  }
  const other = await browser.newPage({ locale: "en-GB" });
  await other.emulateMedia({ reducedMotion: "reduce" });
  await other.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
  await other.getByLabel("Your name").fill("Rita Desk");
  await other.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await other.getByRole("button", { name: "Accept and join" }).click();
  await expect(other.locator('main[data-view="dashboard"]')).toBeVisible();
  return other;
}

test.describe("Suppliers and purchase orders", () => {
  test("add a supplier; draft, send and receive an order in two parts; stock and history follow", async ({ page }) => {
    const s = await salon(page);
    const oil = await s.call("/inventory/products", { name: "Argan oil", costPrice: "8", sellPrice: "20", openingStock: "1" });
    await s.call("/inventory/products", { name: "Shampoo", sellPrice: "12" });

    // Suppliers: the form checks as it goes; a name is the salon's own once.
    await page.goto(`${WEB}/inventory`);
    await page.getByRole("tab", { name: "Suppliers" }).click();
    await expect(page).toHaveURL(/\/inventory\/suppliers$/);
    await expect(page.getByText("No suppliers yet")).toBeVisible();
    await page.getByRole("button", { name: "New supplier" }).click();
    let dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name").fill("Beauty Wholesale");
    await dialog.getByLabel("Email").fill("orders@");
    await dialog.getByRole("button", { name: "Add supplier" }).click();
    await expect(dialog.getByText("Enter a valid email address")).toBeVisible();
    await dialog.getByLabel("Email").fill("orders@beauty.example");
    await dialog.getByLabel("Phone").fill("+1 (416) 555-0142");
    await dialog.getByLabel("Tax number").fill("123456789 RT0001");
    await dialog.getByRole("button", { name: "Add supplier" }).click();
    await expect(page.getByText("Beauty Wholesale added")).toBeVisible();
    const row = page.getByRole("row", { name: "Beauty Wholesale" });
    await expect(row).toContainText("+14165550142 · orders@beauty.example");
    await expect(row).toContainText("123456789 RT0001");
    await page.getByRole("button", { name: "New supplier" }).click();
    dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name").fill("beauty wholesale");
    await dialog.getByRole("button", { name: "Add supplier" }).click();
    await expect(dialog.getByText("There's a supplier with this name")).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();

    // A draft order: the cost comes from the product; empty lines are refused; the total adds up.
    await page.getByRole("tab", { name: "Orders" }).click();
    await expect(page.getByText("No orders yet")).toBeVisible();
    await page.getByRole("button", { name: "New order" }).click();
    dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Save draft" }).click();
    await expect(dialog.getByText("Pick a supplier")).toHaveCount(2); // the empty choice and the error
    await dialog.getByLabel("Supplier").selectOption({ label: "Beauty Wholesale" });
    await dialog.getByLabel("Product on line 1").selectOption({ label: "Argan oil" });
    await expect(dialog.getByLabel("Cost each on line 1")).toHaveValue("8.00");
    await dialog.getByLabel("Quantity on line 1").fill("10");
    await dialog.getByRole("button", { name: "Add a product" }).click();
    await dialog.getByLabel("Product on line 2").selectOption({ label: "Shampoo" });
    await dialog.getByLabel("Quantity on line 2").fill("0");
    await dialog.getByLabel("Cost each on line 2").fill("3.50");
    await dialog.getByRole("button", { name: "Save draft" }).click();
    await expect(dialog.getByText("Line 2: More than 0")).toBeVisible();
    await dialog.getByLabel("Quantity on line 2").fill("5");
    await expect(dialog.getByTestId("order-total")).toHaveText(/97\.50/);
    await dialog.getByLabel("Note").fill("Back door, please");
    await dialog.getByRole("button", { name: "Save draft" }).click();

    await expect(page.getByText("PO-000001 saved as a draft")).toBeVisible();
    await expect(page.getByRole("heading", { name: "PO-000001", level: 1 })).toBeVisible();
    await expect(page.getByText("Draft", { exact: true })).toBeVisible();
    await expect(page.getByTestId("order-line")).toHaveCount(2);
    await expect(page.getByTestId("po-total")).toHaveText(/97\.50/);
    await expect(page.getByRole("form", { name: "Receive delivery" })).toHaveCount(0);

    // Sent: no more changes, only receive or cancel.
    await page.getByRole("button", { name: "Send order" }).click();
    await expect(page.getByText("PO-000001 sent")).toBeVisible();
    await expect(page.getByText("Ordered", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit" })).toHaveCount(0);

    // 6 bottles of oil first, no shampoo yet.
    const form = page.getByRole("form", { name: "Receive delivery" });
    await expect(form.getByLabel("Argan oil came in (pcs)")).toHaveValue("10");
    await form.getByLabel("Argan oil came in (pcs)").fill("6");
    await form.getByLabel("Shampoo came in (pcs)").fill("");
    await form.getByLabel("Note").fill("Box 1 of 2");
    await form.getByRole("button", { name: "Add to stock" }).click();
    await expect(page.getByText("PO-000001: part received")).toBeVisible();
    await expect(page.getByRole("row", { name: "Argan oil" }).getByTestId("received")).toHaveText("6");
    await expect(page.getByText("Part received", { exact: true })).toBeVisible();

    // More than is still to come is refused on its line.
    await expect(form.getByLabel("Argan oil came in (pcs)")).toHaveValue("4");
    await form.getByLabel("Argan oil came in (pcs)").fill("5");
    await form.getByRole("button", { name: "Add to stock" }).click();
    await expect(form.getByText("Only 4 pcs left to receive")).toBeVisible();
    await form.getByLabel("Argan oil came in (pcs)").fill("4");
    await form.getByRole("button", { name: "Add to stock" }).click();
    await expect(page.getByText("PO-000001: all in")).toBeVisible();
    await expect(page.getByText("Received", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("form", { name: "Receive delivery" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cancel order" })).toHaveCount(0);

    // The product: 1 + 10 on the shelf, the order named in its history at its cost.
    await page.getByRole("row", { name: "Argan oil" }).getByRole("button", { name: "Argan oil" }).click();
    await expect(page.getByTestId("branch-stock")).toContainText("11 pcs");
    const ledger = page.getByTestId("movement");
    await expect(ledger.nth(0)).toContainText("+4");
    await expect(ledger.nth(0)).toContainText("PO-000001");
    await expect(ledger.nth(1)).toContainText("+6");
    await expect(ledger.nth(1)).toContainText("CA$8.00 each");
    await expect(ledger.nth(1)).toContainText("Box 1 of 2");

    // The list: received, filtered by status.
    await page.goto(`${WEB}/inventory/orders`);
    await expect(page.getByTestId("order-row")).toContainText("PO-000001");
    await expect(page.getByTestId("order-row")).toContainText("Beauty Wholesale");
    await page.getByLabel("Status").selectOption({ label: "Draft" });
    await expect(page.getByText("No orders like that")).toBeVisible();
    await page.getByLabel("Status").selectOption({ label: "Received" });
    await expect(page.getByTestId("order-row")).toHaveCount(1);
  });

  test("a draft is deleted; an order sent is cancelled keeping what came in; the front desk only looks", async ({ page, browser }) => {
    const s = await salon(page);
    const sup = await s.call("/inventory/suppliers", { name: "Wella" });
    const oil = await s.call("/inventory/products", { name: "Argan oil", sellPrice: "20" });
    const line = { productId: oil.id, qty: "5", unitCost: "9" };
    const draft = await s.call("/inventory/purchase-orders", { supplierId: sup.id, items: [line] });
    const sent = await s.call<{ id: string; items: { id: string }[] }>("/inventory/purchase-orders", { supplierId: sup.id, items: [line] });
    await s.call(`/inventory/purchase-orders/${sent.id}/order`);
    await s.call(`/inventory/purchase-orders/${sent.id}/receive`, { items: [{ itemId: sent.items[0]!.id, qty: "2" }] });

    // The front desk sees the order and its lines, but nothing to change it with.
    const desk = await join(page, browser, s, "receptionist");
    await desk.goto(`${WEB}/inventory/orders`);
    await expect(desk.getByTestId("order-row")).toHaveCount(2);
    await expect(desk.getByRole("button", { name: "New order" })).toHaveCount(0);
    await desk.goto(`${WEB}/inventory/orders/${sent.id}`);
    await expect(desk.getByRole("row", { name: "Argan oil" }).getByTestId("received")).toHaveText("2");
    await expect(desk.getByRole("form", { name: "Receive delivery" })).toHaveCount(0);
    await expect(desk.getByRole("button", { name: "Cancel order" })).toHaveCount(0);
    await desk.close();

    await page.goto(`${WEB}/inventory/orders/${draft.id}`);
    await page.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page).toHaveURL(/\/inventory\/orders$/);
    await expect(page.getByTestId("order-row")).toHaveCount(1);

    await page.getByTestId("order-row").click();
    await page.getByRole("button", { name: "Cancel order" }).click();
    await expect(page.getByRole("dialog")).toContainText("What came in already stays in stock.");
    await page.getByRole("dialog").getByRole("button", { name: "Cancel order" }).click();
    await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(page.getByRole("form", { name: "Receive delivery" })).toHaveCount(0);
    const p = await s.call<{ stockAllBranches: string }>(`/inventory/products/${oil.id}`, undefined, "get");
    expect(p.stockAllBranches).toBe("2");

    // A supplier with nothing still coming can go.
    await page.goto(`${WEB}/inventory/suppliers`);
    await page.getByRole("button", { name: "Delete Wella" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("No suppliers yet")).toBeVisible();
  });
});
