// Phase 8 gift cards (PLAN.md §2G "gift cards"): the front desk sells a gift card for any amount (no client needed, no
// tax, and no gift card can pay for it); once paid its code shows in "Sale complete" (and on the receipt). Later the
// card pays by its code, checked first: a wrong code says so, the real one (typed any way) shows what it holds and
// the payment drops to it when it holds less than is left. The Gift cards page shows each card and what it paid for.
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
  await post("/services", { name: "Cut", durationMin: 30, price: "50" });
  return { ...o, headers };
}

/** A cut (56.50 with HST) in the cart, and the payment step open. */
async function chargeCut(page: Page) {
  await page.goto(`${WEB}/pos`);
  await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Cut/ }).click();
  await page.getByRole("button", { name: /Charge .*56\.50/ }).click();
  return page.getByRole("dialog");
}

test.describe("gift cards", () => {
  test("sold to a walk-in, then spent by its code over two visits", async ({ page }) => {
    const s = await salon(page);

    // Selling: an amount that isn't money holds the charge back; no tax; a gift card can't pay for it.
    await page.goto(`${WEB}/pos`);
    await page.getByRole("button", { name: "Sell a gift card" }).click();
    const line = page.getByRole("listitem", { name: "Gift card" });
    await line.getByLabel("Gift card amount").fill("7S");
    await expect(page.getByRole("button", { name: /^Charge/ })).toBeDisabled();
    await line.getByLabel("Gift card amount").fill("75");
    await expect(line.getByRole("button", { name: "Discount" })).toHaveCount(0);
    await page.getByRole("button", { name: /Charge .*75\.00/ }).click();
    let pay = page.getByRole("dialog");
    await expect(pay.getByLabel("Way of paying 1").locator("option")).toHaveText(["Cash", "Card", "Bank transfer"]);
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    const done = page.getByRole("dialog");
    await expect(done.getByText("Sale complete")).toBeVisible();
    const issued = done.getByTestId("gift-codes");
    await expect(issued).toContainText(/Gift card [A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/);
    const code = (await issued.locator("strong").textContent())!.replace("Gift card ", "").trim();

    // First visit: a wrong code is refused when checked; the real one, typed without dashes, holds 75.
    pay = await chargeCut(page);
    await pay.getByLabel("Way of paying 1").selectOption("gift_card");
    await pay.getByLabel("Gift card code 1").fill("ABCD-EFGH-JKMN");
    await pay.getByRole("button", { name: "Check" }).click();
    await expect(pay.getByTestId("gift-balance")).toHaveText("No gift card with this code");
    await pay.getByLabel("Gift card code 1").fill(code.replaceAll("-", "").toLowerCase());
    await pay.getByRole("button", { name: "Check" }).click();
    await expect(pay.getByTestId("gift-balance")).toHaveText(`${code} holds CA$75.00`);
    await expect(pay.getByLabel("Amount 1")).toHaveValue("56.50");
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText("Sale complete")).toBeVisible();

    // Second visit: the card holds 18.50, so its payment drops to that and cash pays the rest.
    pay = await chargeCut(page);
    await pay.getByLabel("Way of paying 1").selectOption("gift_card");
    await pay.getByLabel("Gift card code 1").fill(code);
    await pay.getByRole("button", { name: "Check" }).click();
    await expect(pay.getByTestId("gift-balance")).toHaveText(`${code} holds CA$18.50`);
    await expect(pay.getByLabel("Amount 1")).toHaveValue("18.50");
    await pay.getByRole("button", { name: "Cash" }).click();
    await expect(pay.getByLabel("Amount 2")).toHaveValue("38.00");
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText("Sale complete")).toBeVisible();

    // The Gift cards page: used up, and what it paid for.
    await page.goto(`${WEB}/pos`);
    await page.getByRole("button", { name: "Gift cards", exact: true }).click();
    const row = page.getByTestId("gift-card-row");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(code);
    await expect(row).toContainText("Used up");
    await expect(row).toContainText("CA$0.00 of CA$75.00 left");
    await page.getByRole("tab", { name: "With money" }).click();
    await expect(page.getByTestId("gift-card-row")).toHaveCount(0);
    await page.getByRole("tab", { name: "All" }).click();
    await page.getByTestId("gift-card-row").click();
    const uses = page.getByRole("dialog").getByTestId("gift-card-use");
    await expect(uses).toHaveCount(2);
    await expect(uses.nth(0)).toContainText("−CA$18.50");
    await expect(uses.nth(0)).toContainText("INV-000003");
    await expect(uses.nth(1)).toContainText("−CA$56.50");

    // What the API kept: the card sold untaxed, its payments by code.
    const list = await (await page.request.get(`${API}/sales`, { headers: s.headers })).json();
    expect(list.data.map((x: { total: string; taxTotal: string }) => [x.total, x.taxTotal])).toEqual([
      ["56.50", "6.50"],
      ["56.50", "6.50"],
      ["75.00", "0.00"],
    ]);
    expect(list.data[0].payments.map((p: { method: string; amount: string; reference: string | null }) => [p.method, p.amount, p.reference])).toEqual([
      ["gift_card", "18.50", code],
      ["cash", "38.00", null],
    ]);
  });
});
