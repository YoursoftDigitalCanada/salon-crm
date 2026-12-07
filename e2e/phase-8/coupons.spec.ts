// Phase 8 coupons (PLAN.md §2G "Discounts (… coupon codes)", "New pages … Coupons"; acceptance #6 "10 % coupon"): the
// owner makes a code on the Coupons page (a bad code and a percent over 100 are caught), changes and pauses it, and
// deletes another. At the till the client's code is applied: a wrong one says why, the right one shows what it takes
// off before tax, the sale counts the use; a coupon that stops fitting the cart says so and holds the charge.
import { expect, type Page, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function salon(page: Page) {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
  const post = async (url: string, data: unknown) => {
    const r = await page.request.post(`${API}${url}`, { headers, data });
    expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  await post("/tax-rates/presets", { province: "ON" });
  const cut = await post("/services", { name: "Cut", durationMin: 30, price: "50" });
  return { ...o, headers, post, cut };
}

test.describe("coupons", () => {
  test("the owner makes, changes, pauses and deletes coupons; mistakes are caught on the form", async ({ page }) => {
    const s = await salon(page);
    await s.post("/coupons", { code: "OLDFLYER", type: "fixed", value: "5" });
    await page.goto(`${WEB}/pos`);
    await page.getByRole("button", { name: "Coupons" }).click();
    await expect(page).toHaveURL(`${WEB}/pos/coupons`);
    const rows = page.getByRole("list", { name: "Coupons" }).getByTestId("coupon-row");
    await expect(rows).toHaveCount(1);

    await page.getByRole("button", { name: "New coupon" }).click();
    let form = page.getByRole("form", { name: "New coupon" });
    await form.getByLabel("Code").fill("ab");
    await form.getByLabel("How much it takes off").fill("150");
    await page.getByRole("button", { name: "Make coupon" }).click();
    await expect(form.getByText("3 to 30 letters, digits, - or _")).toBeVisible();
    await expect(form.getByText("At most 100 %")).toBeVisible();
    await form.getByLabel("Code").fill("welcome 10");
    await form.getByLabel("How much it takes off").fill("10");
    await form.getByLabel("Note").fill("Spring flyers");
    await page.getByRole("button", { name: "Make coupon" }).click();
    await expect(page.getByText("Coupon WELCOME10 made")).toBeVisible();
    await expect(rows).toHaveCount(2);
    const welcome = rows.filter({ hasText: "WELCOME10" });
    await expect(welcome).toContainText("Active");
    await expect(welcome).toContainText("10 % off");
    await expect(welcome).toContainText("Spring flyers");
    await expect(welcome).toContainText("No end date");

    // The same code again is refused (whatever the case).
    await page.getByRole("button", { name: "New coupon" }).click();
    form = page.getByRole("form", { name: "New coupon" });
    await form.getByLabel("Code").fill("Welcome10");
    await form.getByLabel("How much it takes off").fill("5");
    await page.getByRole("button", { name: "Make coupon" }).click();
    await expect(form.getByText("Another coupon has this code")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();

    // Change it: services only, 100 uses, a last day before the first is caught; then paused.
    await welcome.click();
    form = page.getByRole("form", { name: "WELCOME10" });
    await form.getByRole("tab", { name: "Services only" }).click();
    await form.getByLabel("Times it can be used").fill("100");
    await form.getByLabel("First day").fill("2031-06-10");
    await form.getByLabel("Last day").fill("2031-06-01");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(form.getByText("On or after the first day")).toBeVisible();
    await form.getByLabel("First day").fill("");
    await form.getByLabel("Last day").fill("2031-06-30");
    await form.getByLabel("Active (the till takes it)").uncheck();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Coupon WELCOME10 saved")).toBeVisible();
    await expect(welcome).toContainText("Paused");
    await expect(welcome).toContainText("10 % off services");
    await expect(welcome).toContainText("0 of 100 used");
    await expect(welcome).toContainText("Until 2031-06-30");
    await page.getByRole("tab", { name: "Paused" }).click();
    await expect(rows).toHaveCount(1);
    await page.getByRole("tab", { name: "All" }).click();

    // Delete the old one.
    await rows.filter({ hasText: "OLDFLYER" }).click();
    await page.getByRole("button", { name: "Delete coupon" }).click();
    await page.getByRole("dialog", { name: "Delete coupon OLDFLYER?" }).getByRole("button", { name: "Delete coupon" }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("WELCOME10");
  });

  test("at the till: a wrong code says why, the right one comes off before tax, and the sale counts the use", async ({ page }) => {
    const s = await salon(page);
    const ten = await s.post("/coupons", { code: "TEN", type: "percent", value: "10", maxUses: 5 });
    await s.post("/coupons", { code: "SHOPONLY", type: "fixed", value: "5", appliesTo: "products" });
    await page.goto(`${WEB}/pos`);
    await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Cut/ }).click();
    const coupon = page.getByRole("form", { name: "Coupon" });
    await coupon.getByRole("button", { name: "Apply" }).click();
    await expect(coupon.getByText("Enter a code")).toBeVisible();
    await coupon.getByLabel("Coupon").fill("nope");
    await coupon.getByRole("button", { name: "Apply" }).click();
    await expect(coupon.getByText("No coupon with this code")).toBeVisible();
    await coupon.getByLabel("Coupon").fill("shoponly");
    await coupon.getByRole("button", { name: "Apply" }).click();
    await expect(coupon.getByText("This coupon is for products: there are none in the cart")).toBeVisible();

    await coupon.getByLabel("Coupon").fill("ten");
    await coupon.getByRole("button", { name: "Apply" }).click();
    const applied = page.getByTestId("coupon-applied");
    await expect(applied).toContainText("TEN");
    await expect(applied).toContainText(/5\.00 off/);
    // 50 − 5 = 45; HST 13 % = 5.85; 50.85. The cart discount is put away while a coupon is on.
    const totals = page.getByTestId("totals");
    await expect(totals.getByTestId("total")).toContainText(/50\.85/);
    await expect(totals).toContainText(/HST 13 %\s*.*5\.85/);
    await expect(page.getByRole("group", { name: "Discount on the whole cart" })).toHaveCount(0);

    await page.getByRole("button", { name: /^Charge/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText("Sale complete")).toBeVisible();
    const used = await (await page.request.get(`${API}/coupons/${ten.id}`, { headers: s.headers })).json();
    expect(used).toMatchObject({ usedCount: 1, status: "active" });
    const sales = await (await page.request.get(`${API}/sales`, { headers: s.headers })).json();
    expect(sales.data[0]).toMatchObject({ coupon: { code: "TEN" }, discountTotal: "5.00", total: "50.85" });
  });

  test("a coupon that stops fitting the cart says so and holds the charge until it's removed", async ({ page }) => {
    const s = await salon(page);
    await s.post("/coupons", { code: "BIGSPEND", type: "fixed", value: "10", minSpend: "80" });
    await page.goto(`${WEB}/pos`);
    const cut = page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Cut/ });
    await cut.click();
    await cut.click();
    const coupon = page.getByRole("form", { name: "Coupon" });
    await coupon.getByLabel("Coupon").fill("BIGSPEND");
    await coupon.getByRole("button", { name: "Apply" }).click();
    // 100 − 10 = 90 + 11.70 HST.
    await expect(page.getByTestId("totals").getByTestId("total")).toContainText(/101\.70/);

    await page.getByRole("group", { name: "How many Cut" }).getByRole("button", { name: "One less" }).click();
    const group = page.getByRole("group", { name: "Coupon" });
    await expect(group.getByText("Spend at least 80.00 to use this coupon")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Charge/ })).toBeDisabled();
    await group.getByRole("button", { name: "Remove coupon BIGSPEND" }).click();
    await expect(page.getByTestId("totals").getByTestId("total")).toContainText(/56\.50/);
    await expect(page.getByRole("button", { name: /^Charge/ })).toBeEnabled();
    await expect(page.getByRole("group", { name: "Discount on the whole cart" })).toBeVisible();
  });
});
