// Phase 8 POS terminal (PLAN.md §2G "POS & checkout", acceptance #6): an Ontario salon rings up a cut with its stylist
// and a 10 % discount plus two bottles scanned by barcode and a tip, sees HST on the discounted price, splits the
// payment over card and cash (with change), and the sale gets its invoice number. Card over the amount due is
// refused before it reaches the till; a part payment leaves the sale open. An India salon sees GST inside the price
// and can take UPI.
import { expect, type Page, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function salon(page: Page, timezone: string) {
  const o = await registerOwner(page, { timezone });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
  const post = async (url: string, data: unknown) => {
    const r = await page.request.post(`${API}${url}`, { headers, data });
    expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  if (timezone === "America/Toronto") await post("/tax-rates/presets", { province: "ON" });
  const cut = await post("/services", { name: "Cut", durationMin: 30, price: "50" });
  const asha = await post("/staff", { name: "Asha" });
  const client = await post("/clients", { firstName: "Mira", lastName: "Shah", phone: `+1416555${String(Date.now() % 10_000).padStart(4, "0")}` });
  const barcode = `0${Date.now()}`.slice(0, 13);
  await sql("INSERT INTO products (tenant_id, name, brand, barcode, sell_price) VALUES ($1, 'Argan oil', 'Moroccan Co', $2, 35)", [o.tenantId, barcode]);
  return { ...o, headers, cut, asha, client, barcode };
}

test.describe("POS terminal", () => {
  test("a cut with its stylist and a discount, two bottles by barcode, a tip; split over card and cash with change", async ({ page }) => {
    const s = await salon(page, "America/Toronto");
    await page.goto(`${WEB}/pos`);
    await expect(page.getByRole("heading", { name: "Checkout" })).toBeVisible();
    await expect(page.getByText("The cart is empty")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Charge/ })).toBeDisabled();

    // The cut, with Asha and 10 % off.
    await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Cut/ }).click();
    const cut = page.getByRole("listitem", { name: "Cut" });
    await cut.getByLabel("Stylist for Cut").selectOption({ label: "Asha" });
    await cut.getByRole("button", { name: "Discount" }).click();
    await cut.getByLabel("Discount value (Discount on Cut)").fill("10");

    // The scanner types the barcode and presses Enter, twice; an unknown code says so.
    await page.getByRole("tab", { name: "Products", exact: true }).click();
    const search = page.getByPlaceholder("Search products or scan a barcode");
    await search.fill(s.barcode);
    await search.press("Enter");
    await expect(page.getByRole("listitem", { name: "Argan oil" })).toBeVisible();
    await search.fill(s.barcode);
    await search.press("Enter");
    await expect(page.getByRole("listitem", { name: "Argan oil" }).getByTestId("qty")).toHaveText("2");
    await search.fill("999999");
    await search.press("Enter");
    await expect(page.getByText("No product with this barcode")).toBeVisible();

    // The client and a $5 tip.
    await page.getByPlaceholder("Find a client (name or phone)").fill("Mira");
    await page.getByRole("list", { name: "Clients found" }).getByRole("button", { name: /Mira Shah/ }).click();
    await expect(page.getByTestId("pos-client")).toContainText("Mira Shah");
    await page.getByLabel("Tip").fill("5");

    // 45 + 70 = 115 after the discount; HST 13 % = 14.95; + 5 tip = 134.95.
    const totals = page.getByTestId("totals");
    await expect(page.getByTestId("total")).toHaveText(/134\.95/);
    await expect(totals).toContainText("Subtotal");
    await expect(totals).toContainText(/120\.00/);
    await expect(totals).toContainText(/HST 13 %/);
    await expect(totals).toContainText(/14\.95/);
    await expect(cut).toContainText(/50\.85/); // 45 + HST

    // Card 100, cash 40 for the rest: 5.05 change.
    await page.getByRole("button", { name: /Charge .*134\.95/ }).click();
    const pay = page.getByRole("dialog");
    await pay.getByLabel("Way of paying 1").selectOption("card");
    await pay.getByLabel("Amount 1").fill("150");
    await expect(pay.getByText("Only cash can be more than what's due")).toBeVisible();
    await expect(pay.getByRole("button", { name: "Complete the sale" })).toBeDisabled();
    await pay.getByLabel("Amount 1").fill("100");
    await expect(pay.getByTestId("left")).toHaveText(/34\.95/);
    await pay.getByRole("button", { name: "Cash" }).click();
    await pay.getByLabel("Amount 2").fill("40");
    await expect(pay.getByTestId("change")).toHaveText(/5\.05/);
    await pay.getByRole("button", { name: "Complete the sale" }).click();

    const done = page.getByRole("dialog");
    await expect(done.getByText("Sale complete")).toBeVisible();
    await expect(done.getByText("Invoice INV-000001")).toBeVisible();
    await expect(done.getByTestId("give-change")).toHaveText(/5\.05/);
    await expect(done).toContainText("Mira Shah");

    // The API kept it exactly so.
    const list = await (await page.request.get(`${API}/sales`, { headers: s.headers })).json();
    expect(list.data[0]).toMatchObject({ invoiceNo: "INV-000001", status: "paid", total: "134.95", tipTotal: "5.00", taxTotal: "14.95", client: { name: "Mira Shah" } });
    expect(list.data[0].payments.map((p: { method: string; amount: string }) => [p.method, p.amount])).toEqual([
      ["card", "100.00"],
      ["cash", "34.95"],
    ]);
    expect(list.data[0].items[0]).toMatchObject({ name: "Cut", staffId: s.asha.id, discount: "5.00" });

    await done.getByRole("button", { name: "Next sale" }).click();
    await expect(page.getByText("The cart is empty")).toBeVisible();
  });

  test("a part payment leaves the sale open; a cart discount and removing a line update the total", async ({ page }) => {
    await salon(page, "America/Toronto");
    await page.goto(`${WEB}/pos`);
    const services = page.getByRole("list", { name: "Services" });
    await services.getByRole("button", { name: /Cut/ }).click();
    await services.getByRole("button", { name: /Cut/ }).click();
    const cut = page.getByRole("listitem", { name: "Cut" });
    await expect(cut.getByTestId("qty")).toHaveText("2");
    await expect(page.getByTestId("total")).toHaveText(/113\.00/);
    await cut.getByRole("button", { name: "One less" }).click();
    await expect(page.getByTestId("total")).toHaveText(/56\.50/);

    const whole = page.getByRole("group", { name: "Discount on the whole cart" });
    await whole.getByRole("tab", { name: "Amount" }).click();
    await whole.getByLabel(/Discount value/).fill("10.555");
    await expect(whole.getByText("An amount with up to 2 decimals")).toBeVisible();
    await whole.getByLabel(/Discount value/).fill("10");
    await expect(page.getByTestId("total")).toHaveText(/45\.20/);

    await page.getByRole("button", { name: /Charge .*45\.20/ }).click();
    const pay = page.getByRole("dialog");
    await pay.getByLabel("Amount 1").fill("20");
    await expect(pay.getByText("the sale stays open")).toBeVisible();
    await pay.getByRole("button", { name: "Save, part paid" }).click();
    await expect(page.getByRole("dialog").getByText("Saved, part paid")).toBeVisible();
    await expect(page.getByRole("dialog")).toContainText(/25\.20 still to pay/);
    await page.getByRole("button", { name: "Next sale" }).click();

    await services.getByRole("button", { name: /Cut/ }).click();
    await page.getByRole("button", { name: "Remove Cut" }).click();
    await expect(page.getByText("The cart is empty")).toBeVisible();
  });

  test("India: GST is inside the price, split into CGST and SGST, and UPI is a way to pay", async ({ page }) => {
    await salon(page, "Asia/Kolkata");
    await page.goto(`${WEB}/pos`);
    await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Cut/ }).click();
    const totals = page.getByTestId("totals");
    await expect(page.getByTestId("total")).toHaveText(/50\.00/);
    await expect(totals).toContainText("CGST 9 % (included)");
    await expect(totals).toContainText("SGST 9 % (included)");
    await page.getByRole("button", { name: /^Charge/ }).click();
    const pay = page.getByRole("dialog");
    await pay.getByLabel("Way of paying 1").selectOption("upi");
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText("Sale complete")).toBeVisible();
  });

  test("a Canadian salon has no UPI; a salon with no products says how to add them", async ({ page }) => {
    const o = await registerOwner(page, { timezone: "America/Toronto" });
    const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
    await page.request.post(`${API}/services`, { headers, data: { name: "Blow-dry", durationMin: 30, price: "40" } });
    await page.goto(`${WEB}/pos`);
    await page.getByRole("tab", { name: "Products", exact: true }).click();
    await expect(page.getByText("No products yet")).toBeVisible();
    await page.getByRole("tab", { name: "Services", exact: true }).click();
    await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Blow-dry/ }).click();
    await page.getByRole("button", { name: /^Charge/ }).click();
    const methods = await page.getByRole("dialog").getByLabel("Way of paying 1").locator("option").allTextContents();
    expect(methods).toEqual(["Cash", "Card", "Bank transfer", "Gift card"]);
  });
});
