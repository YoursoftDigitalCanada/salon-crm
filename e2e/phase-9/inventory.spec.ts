// Phase 9 inventory screens (PLAN.md §2H "Inventory", Phase 9): the owner adds a product with what's on the shelf,
// takes stock in and out by hand (receiving at a cost, salon use, a count), is refused using more than there is, sees
// every change in the product's ledger, and a sale at the till takes the bottle off the shelf. Categories group
// products and filter the list; low stock is marked and filtered. A salon with two branches moves stock between them.
// The front desk sees stock but can't change it; a stylist doesn't see Inventory at all.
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
  return { ...o, headers, call };
}

async function mailLink(page: Page, to: string, kind: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const m = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=${kind}`)).json()).data[0];
    if (m) return m.link as string;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no ${kind} mail to ${to}`);
}

async function join(page: Page, browser: Browser, s: Awaited<ReturnType<typeof salon>>, role: string): Promise<Page> {
  const email = uniqueEmail(role);
  await s.call("/invitations", { email, role });
  const link = await mailLink(page, email, "invitation");
  const other = await browser.newPage({ locale: "en-GB" });
  await other.emulateMedia({ reducedMotion: "reduce" });
  await other.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
  await other.getByLabel("Your name").fill("Rita Desk");
  await other.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await other.getByRole("button", { name: "Accept and join" }).click();
  await expect(other.locator('main[data-view="dashboard"]')).toBeVisible();
  return other;
}

const stockForm = (page: Page) => page.getByRole("form", { name: "Change stock" });

async function change(page: Page, kind: string, qty: string, extra: { cost?: string; note?: string } = {}) {
  const form = stockForm(page);
  await form.getByRole("tab", { name: kind, exact: true }).click();
  await form.getByLabel(/^How many/).fill(qty);
  if (extra.cost) await form.getByLabel("Cost each").fill(extra.cost);
  if (extra.note) await form.getByLabel("Note").fill(extra.note);
  await form.locator('button[type="submit"]').click();
}

test.describe("Inventory", () => {
  test("add a product with opening stock; receive, use, count; using more than there is is refused; a sale takes it off", async ({ page }) => {
    const s = await salon(page);
    await page.goto(`${WEB}/dashboard`);
    await page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Inventory" }).click();
    await expect(page).toHaveURL(`${WEB}/inventory`);
    await expect(page.getByRole("heading", { name: "Inventory", level: 1 })).toBeVisible();
    await expect(page.getByText("No products yet")).toBeVisible();

    // The form checks before it sends: a name, a price, and some use.
    await page.getByRole("button", { name: "New product" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Add product" }).click();
    await expect(dialog.getByText("Required")).toBeVisible();
    await expect(dialog.getByText("Up to 2 decimals")).toBeVisible();
    await dialog.getByLabel("Sold to clients").uncheck();
    await dialog.getByRole("button", { name: "Add product" }).click();
    await expect(dialog.getByText("Sold to clients, used in the salon, or both")).toBeVisible();
    await dialog.getByLabel("Sold to clients").check();

    const barcode = `0${Date.now()}`.slice(0, 13);
    await dialog.getByLabel("Name").fill("Argan oil");
    await dialog.getByLabel("Brand").fill("Moroccan Co");
    await dialog.getByLabel("Barcode").fill(barcode);
    await dialog.getByLabel("Cost price").fill("8");
    await dialog.getByLabel("Selling price").fill("20");
    await dialog.getByLabel("Low at").fill("5");
    await dialog.getByLabel("On the shelf now").fill("6");
    await dialog.getByRole("button", { name: "Add product" }).click();

    // Straight to the product: 6 on the shelf, the opening stock in its history.
    await expect(page.getByText("Argan oil added")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Argan oil", level: 1 })).toBeVisible();
    const id = page.url().split("/").pop()!;
    const stock = page.getByTestId("branch-stock");
    await expect(stock).toHaveCount(1);
    await expect(stock).toContainText("6 pcs");
    await expect(stock).toContainText("In stock");
    const ledger = page.getByTestId("movement");
    await expect(ledger).toHaveCount(1);
    await expect(ledger.first()).toContainText("+6");
    await expect(ledger.first()).toContainText("Opening stock");
    // One branch: no branch pickers, nothing to move stock to.
    await expect(stockForm(page).getByRole("tab", { name: "Moved" })).toHaveCount(0);

    // Using 10 of 6 is refused; 2 leaves 4, which is low (at or below 5).
    await change(page, "Used", "10");
    await expect(stockForm(page).getByText(/^Only 6 pcs in stock at /)).toBeVisible();
    await expect(stock).toContainText("6 pcs");
    await change(page, "Used", "abc");
    await expect(stockForm(page).getByText("A number, up to 4 decimals")).toBeVisible();
    await change(page, "Used", "2", { note: "Colour bar" });
    await expect(page.getByText("Use recorded")).toBeVisible();
    await expect(stock).toContainText("4 pcs");
    await expect(stock).toContainText("Low");

    // 10 received at 7.50 each; then a count finds 12 (2 gone); counting 12 again changes nothing.
    await change(page, "Received", "10", { cost: "7.50" });
    await expect(page.getByText("Stock received")).toBeVisible();
    await expect(stock).toContainText("14 pcs");
    await expect(stock).toContainText("In stock");
    await change(page, "Counted", "12");
    await expect(page.getByText("Stock counted")).toBeVisible();
    await expect(stock).toContainText("12 pcs");
    await change(page, "Counted", "12");
    await expect(stockForm(page).getByText("12 pcs in stock already")).toBeVisible();

    await expect(ledger).toHaveCount(4);
    await expect(ledger.nth(0)).toContainText("-2");
    await expect(ledger.nth(0)).toContainText("Adjusted");
    await expect(ledger.nth(1)).toContainText("+10");
    await expect(ledger.nth(1)).toContainText("Received");
    await expect(ledger.nth(1)).toContainText("CA$7.50 each");
    await expect(ledger.nth(2)).toContainText("-2");
    await expect(ledger.nth(2)).toContainText("Used in the salon");
    await expect(ledger.nth(2)).toContainText("Colour bar");

    // The list: 12 on the shelf, not low; the low filter finds nothing; search by barcode finds it.
    await page.getByRole("button", { name: "Inventory" }).first().click();
    await expect(page).toHaveURL(`${WEB}/inventory`);
    const row = page.getByTestId("product-row");
    await expect(row).toHaveCount(1);
    await expect(row.getByTestId("stock")).toHaveText("12 pcs");
    await expect(row).toContainText("In stock");
    await expect(row).toContainText("CA$20.00");
    await page.getByRole("tab", { name: "Low" }).click();
    await expect(page.getByText("No products match")).toBeVisible();
    await page.getByRole("tab", { name: "All" }).click();
    await page.getByPlaceholder("Search name, brand, SKU or barcode").fill(barcode);
    await expect(row).toHaveCount(1);
    await page.getByPlaceholder("Search name, brand, SKU or barcode").fill("nothing like it");
    await expect(page.getByText("No products match")).toBeVisible();

    // A bottle sold at the till comes off the shelf, and the ledger names the invoice.
    await page.goto(`${WEB}/pos`);
    await page.getByRole("tab", { name: "Products", exact: true }).click();
    const search = page.getByPlaceholder("Search products or scan a barcode");
    await search.fill(barcode);
    await search.press("Enter");
    await expect(page.getByRole("listitem", { name: "Argan oil" })).toBeVisible();
    await page.getByRole("button", { name: /^Charge .*20\.00/ }).click();
    const pay = page.getByRole("dialog");
    await pay.getByLabel("Amount 1").fill("20");
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText("Invoice INV-000001")).toBeVisible();

    await page.goto(`${WEB}/inventory/${id}`);
    await expect(stock).toContainText("11 pcs");
    await expect(ledger.first()).toContainText("-1");
    await expect(ledger.first()).toContainText("Sold");
    await expect(ledger.first()).toContainText("INV-000001");
    const api = await s.call<{ stock: { qty: string }[] }>(`/inventory/products/${id}`, undefined, "get");
    expect(api.stock[0]!.qty).toBe("11");
  });

  test("categories group the list; a duplicate name is refused; editing and deleting a product", async ({ page }) => {
    const s = await salon(page);
    await s.call("/inventory/products", { name: "Developer 6%", sellPrice: "0", isRetail: false, isProfessional: true, unit: "ml", openingStock: "900" });
    await page.goto(`${WEB}/inventory`);
    await page.getByRole("button", { name: "Categories" }).click();
    const cats = page.getByRole("dialog");
    await cats.getByLabel("Category name").fill("Colour");
    await cats.getByRole("button", { name: "Add" }).click();
    await expect(cats.getByRole("listitem", { name: "Colour" })).toContainText("0 products");
    await cats.getByLabel("Category name").fill("colour");
    await cats.getByRole("button", { name: "Add" }).click();
    await expect(cats.getByText("There's a category with this name")).toBeVisible();
    await cats.getByLabel("Category name").fill("Hair care");
    await cats.getByRole("button", { name: "Add" }).click();
    await cats.getByRole("button", { name: "Rename Hair care" }).click();
    await cats.getByLabel("Rename Hair care").fill("Retail hair care");
    await cats.getByRole("button", { name: "Save" }).click();
    await expect(cats.getByRole("listitem", { name: "Retail hair care" })).toBeVisible();
    await cats.getByRole("button", { name: "Done" }).click();

    // Salon-use stock shows as such; put it in Colour and make it low at 1000 ml.
    const row = page.getByTestId("product-row");
    await expect(row).toContainText("Salon use");
    await expect(row.getByTestId("stock")).toHaveText("900 ml");
    await row.getByRole("button", { name: "Developer 6%" }).click();
    await page.getByRole("button", { name: "Edit" }).click();
    const edit = page.getByRole("dialog");
    await edit.getByLabel("Category").selectOption({ label: "Colour" });
    await edit.getByLabel("Low at").fill("1000");
    await edit.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Developer 6% saved")).toBeVisible();
    await expect(page.getByTestId("branch-stock")).toContainText("Low");

    await page.getByRole("button", { name: "Inventory" }).first().click();
    await page.getByLabel("Category").selectOption({ label: "Retail hair care" });
    await expect(page.getByText("No products match")).toBeVisible();
    await page.getByLabel("Category").selectOption({ label: "Colour" });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Colour");
    await page.getByLabel("Category").selectOption({ label: "All categories" });
    await page.getByRole("tab", { name: "Low" }).click();
    await expect(row).toHaveCount(1);

    // Deleting asks first; it leaves the list.
    await row.getByRole("button", { name: "Developer 6%" }).click();
    await page.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByRole("dialog")).toContainText("Past sales and its stock history stay.");
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page).toHaveURL(`${WEB}/inventory`);
    await expect(page.getByText("No products yet")).toBeVisible();
  });

  test("two branches: stock is kept per branch and moved between them", async ({ page }) => {
    const s = await salon(page);
    const uptown = await s.call("/branches", { name: "Uptown", timezone: "America/Toronto" });
    const p = await s.call("/inventory/products", { name: "Shampoo", sellPrice: "18", openingStock: "5" });
    await page.goto(`${WEB}/inventory/${p.id}`);
    const stock = page.getByTestId("branch-stock");
    await expect(stock).toHaveCount(2);
    await expect(page.getByRole("listitem", { name: "Uptown" })).toContainText("0 pcs");
    await expect(page.getByRole("listitem", { name: "Uptown" })).toContainText("Out");

    const form = stockForm(page);
    await form.getByRole("tab", { name: "Moved", exact: true }).click();
    await expect(form.getByLabel("To", { exact: true })).toHaveValue(uptown.id);
    // Moving from Uptown turns the destination round, never the same branch.
    await form.getByLabel("From", { exact: true }).selectOption({ label: "Uptown" });
    await expect(form.getByLabel("To", { exact: true })).not.toHaveValue(uptown.id);
    await form.getByLabel("From", { exact: true }).selectOption({ index: 0 });
    await form.getByLabel("To", { exact: true }).selectOption({ label: "Uptown" });
    await form.getByLabel(/^How many/).fill("8");
    await form.getByRole("button", { name: "Move stock" }).click();
    await expect(form.getByText(/^Only 5 pcs in stock at /)).toBeVisible();
    await form.getByLabel(/^How many/).fill("2");
    await form.getByRole("button", { name: "Move stock" }).click();
    await expect(page.getByText("Stock moved")).toBeVisible();
    await expect(page.getByRole("listitem", { name: "Uptown" })).toContainText("2 pcs");
    await expect(stock.first()).toContainText("3 pcs");
    await expect(page.getByTestId("movement").filter({ hasText: "Moved out" })).toContainText("-2");
    await expect(page.getByTestId("movement").filter({ hasText: "Moved in" })).toContainText("+2");

    // The list shows one branch at a time.
    await page.goto(`${WEB}/inventory`);
    await expect(page.getByTestId("stock")).toHaveText("3 pcs");
    await page.getByLabel("Branch").selectOption({ label: "Uptown" });
    await expect(page.getByTestId("stock")).toHaveText("2 pcs");
  });

  test("the front desk sees stock but can't change it; a stylist doesn't see Inventory", async ({ page, browser }) => {
    const s = await salon(page);
    const p = await s.call("/inventory/products", { name: "Argan oil", sellPrice: "20", openingStock: "3" });

    const desk = await join(page, browser, s, "receptionist");
    await desk.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Inventory" }).click();
    await expect(desk.getByTestId("product-row")).toHaveCount(1);
    await expect(desk.getByRole("button", { name: "New product" })).toHaveCount(0);
    await expect(desk.getByRole("button", { name: "Categories" })).toHaveCount(0);
    await desk.goto(`${WEB}/inventory/${p.id}`);
    await expect(desk.getByTestId("branch-stock")).toContainText("3 pcs");
    await expect(desk.getByTestId("movement")).toHaveCount(1);
    await expect(desk.getByRole("form", { name: "Change stock" })).toHaveCount(0);
    await expect(desk.getByRole("button", { name: "Edit" })).toHaveCount(0);
    await desk.close();

    const stylist = await join(page, browser, s, "staff");
    await expect(stylist.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Inventory" })).toHaveCount(0);
    await stylist.goto(`${WEB}/inventory`);
    await expect(stylist.getByText("You don’t have access to this page")).toBeVisible();
    await stylist.close();
  });
});
