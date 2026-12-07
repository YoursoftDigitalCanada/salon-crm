// Phase 8 client wallet (PLAN.md §2G "client wallet/credit"): at the till, once a client is chosen, the front desk
// adds wallet credit (an amount that isn't money holds the charge back), the client pays for it, and next time the
// credit pays for a cut. The client's profile shows the wallet's history, where the owner adds or takes off credit
// (never more than there is). Without a client there's no credit to add.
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
  const client = await post("/clients", { firstName: "Mira", lastName: "Shah" });
  return { ...o, headers, cut, client };
}

async function pickMira(page: Page) {
  await page.getByPlaceholder("Find a client (name or phone)").fill("Mira");
  await page.getByRole("list", { name: "Clients found" }).getByRole("button", { name: /Mira Shah/ }).click();
  await expect(page.getByTestId("pos-client")).toContainText("Mira Shah");
}

test.describe("client wallet", () => {
  test("credit bought at the till, spent on a cut, and adjusted on the client's profile", async ({ page }) => {
    const s = await salon(page);

    // No client, no credit to add.
    await page.goto(`${WEB}/pos`);
    await expect(page.getByRole("button", { name: "Add wallet credit" })).toHaveCount(0);
    await pickMira(page);
    await page.getByRole("button", { name: "Add wallet credit" }).click();
    const line = page.getByRole("listitem", { name: "Wallet top-up" });
    await line.getByLabel("Credit amount").fill("1OO");
    await expect(page.getByRole("button", { name: /^Charge/ })).toBeDisabled();
    await line.getByLabel("Credit amount").fill("100");
    // No tax on credit, and no discount field on its line.
    await expect(line.getByRole("button", { name: "Discount" })).toHaveCount(0);
    await expect(line.getByRole("group", { name: /How many/ })).toHaveCount(0);
    await page.getByRole("button", { name: /Charge .*100\.00/ }).click();
    let pay = page.getByRole("dialog");
    // The wallet can't pay for its own top-up.
    await expect(pay.getByLabel("Way of paying 1").locator("option")).toHaveText(["Cash", "Card", "Bank transfer", "Gift card"]);
    await pay.getByLabel("Way of paying 1").selectOption("card");
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText("Sale complete")).toBeVisible();

    // Next visit: the cut (56.50 with HST) paid from the wallet.
    await page.goto(`${WEB}/pos`);
    await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Cut/ }).click();
    await pickMira(page);
    // (A cut's line does have them.)
    const cutLine = page.getByRole("listitem", { name: "Cut" });
    await expect(cutLine.getByRole("button", { name: "Discount" })).toHaveCount(1);
    await expect(cutLine.getByRole("group", { name: "How many Cut" })).toHaveCount(1);
    await page.getByRole("button", { name: /Charge .*56\.50/ }).click();
    pay = page.getByRole("dialog");
    await expect(pay.getByTestId("client-credit")).toContainText("100.00");
    await pay.getByLabel("Amount 1").fill("6.50");
    await pay.getByRole("button", { name: "Wallet credit" }).click();
    await expect(pay.getByLabel("Way of paying 2")).toHaveValue("wallet");
    await expect(pay.getByLabel("Amount 2")).toHaveValue("50.00");
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText("Sale complete")).toBeVisible();

    // The profile: 100 − 50 = 50.00; adjusting can't take off more than there is.
    await page.goto(`${WEB}/contacts/${s.client.id}`);
    await page.getByRole("tablist", { name: "Profile sections" }).getByRole("tab", { name: "Wallet" }).click();
    await expect(page.getByTestId("wallet-balance")).toHaveText(/50\.00/);
    const entries = page.getByTestId("wallet-entry");
    await expect(entries).toHaveCount(2);
    await expect(entries.nth(0)).toContainText("Spent");
    await expect(entries.nth(1)).toContainText("Top-up");
    await expect(entries.nth(1)).toContainText("INV-000001");
    const adjust = page.getByRole("form", { name: "Adjust credit" });
    await adjust.getByLabel("Amount to add or take off").fill("-60");
    await adjust.getByLabel("Why").fill("Typo");
    await adjust.getByRole("button", { name: "Save" }).click();
    await expect(adjust.getByText("At most 50.00 can be taken off")).toBeVisible();
    await adjust.getByLabel("Amount to add or take off").fill("12.25");
    await adjust.getByLabel("Why").fill("Paid by e-transfer");
    await adjust.getByRole("button", { name: "Save" }).click();
    await expect(page.getByTestId("wallet-balance")).toHaveText(/62\.25/);
    await expect(entries.nth(0)).toContainText("Adjusted");
    await expect(entries.nth(0)).toContainText("Paid by e-transfer");

    // What the API kept: no tax on the top-up, the cut paid partly in cash.
    const list = await (await page.request.get(`${API}/sales`, { headers: s.headers })).json();
    expect(list.data.map((x: { total: string; taxTotal: string }) => [x.total, x.taxTotal])).toEqual([
      ["56.50", "6.50"],
      ["100.00", "0.00"],
    ]);
  });
});
