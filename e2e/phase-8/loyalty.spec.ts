// Phase 8 loyalty points (PLAN.md §2G "Loyalty points"): the owner turns loyalty on in Settings → Loyalty (a bad
// value is caught), a client's paid sale earns points, the till shows what the client has and takes part of a sale in
// points (a refused amount says why), and the client's profile shows every change, where the owner adjusts by hand.
// With loyalty off the till doesn't offer points at all.
import { expect, type Page, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function salon(page: Page) {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
  const send = async (method: "post" | "put", url: string, data: unknown) => {
    const r = await page.request[method](`${API}${url}`, { headers, data });
    expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  await send("post", "/tax-rates/presets", { province: "ON" });
  const cut = await send("post", "/services", { name: "Cut", durationMin: 30, price: "50" });
  const client = await send("post", "/clients", { firstName: "Mira", lastName: "Shah" });
  return { ...o, headers, send, cut, client };
}

async function chargeCutFor(page: Page) {
  await page.goto(`${WEB}/pos`);
  await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Cut/ }).click();
  await page.getByPlaceholder("Find a client (name or phone)").fill("Mira");
  await page.getByRole("list", { name: "Clients found" }).getByRole("button", { name: /Mira Shah/ }).click();
  await expect(page.getByTestId("pos-client")).toContainText("Mira Shah");
  await page.getByRole("button", { name: /Charge .*56\.50/ }).click();
  return page.getByRole("dialog");
}

test.describe("loyalty points", () => {
  test("turned on in settings, earned on a sale, spent at the till, adjusted on the client's profile", async ({ page }) => {
    const s = await salon(page);

    // Settings → Loyalty: a point worth 0 is caught; then on, at most half a sale in points.
    await page.goto(`${WEB}/settings/loyalty`);
    const form = page.getByRole("form", { name: "Loyalty points" });
    await form.getByLabel("Loyalty points on").check();
    await form.getByLabel("A point is worth").fill("0");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form.getByText("More than 0")).toBeVisible();
    await form.getByLabel("A point is worth").fill("0.05");
    await form.getByLabel("Most of a sale points can pay (%)").fill("50");
    await expect(page.getByTestId("loyalty-example")).toContainText("100 points");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Saved.")).toBeVisible();

    // A welcome gift and a paid cut (50 before tax earns 50): 450 points.
    await s.send("post", `/clients/${s.client.id}/loyalty`, { points: 400, note: "Welcome" });
    await s.send("post", "/sales", { clientId: s.client.id, items: [{ type: "service", refId: s.cut.id }], payments: [{ method: "cash", amount: "56.50" }] });

    // At the till: 40 cash, the rest in points (16.50 = 330 points); a price that isn't whole points is refused.
    const pay = await chargeCutFor(page);
    await expect(pay.getByTestId("client-points")).toContainText("450 points");
    await expect(pay.getByTestId("client-points")).toContainText("22.50");
    await pay.getByLabel("Amount 1").fill("40");
    await pay.getByRole("button", { name: "Points" }).click();
    await expect(pay.getByLabel("Way of paying 2")).toHaveValue("loyalty");
    await expect(pay.getByLabel("Amount 2")).toHaveValue("16.50");
    await pay.getByLabel("Amount 2").fill("16.47");
    await pay.getByRole("button", { name: "Save, part paid" }).click();
    await expect(pay.getByText("Points pay in steps of 0.05 (one point each)")).toBeVisible();
    await pay.getByLabel("Amount 2").fill("16.50");
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText("Sale complete")).toBeVisible();

    // The profile: 450 − 330 + 33 earned on the 33.50 not paid in points = 153.
    await page.goto(`${WEB}/contacts/${s.client.id}`);
    await page.getByRole("tablist", { name: "Profile sections" }).getByRole("tab", { name: "Loyalty" }).click();
    await expect(page.getByTestId("loyalty-balance")).toHaveText("153 points");
    const entries = page.getByTestId("loyalty-entry");
    await expect(entries).toHaveCount(4);
    await expect(entries.nth(0)).toContainText("Earned");
    await expect(entries.nth(0)).toContainText("+33");
    await expect(entries.nth(1)).toContainText("Paid with");
    await expect(entries.nth(1)).toContainText("-330");
    await expect(entries.nth(3)).toContainText("Welcome");

    // Adjusting: can't take off more than there is; with a note it's saved.
    const adjust = page.getByRole("form", { name: "Adjust points" });
    await adjust.getByLabel("Points to add or take off").fill("-500");
    await adjust.getByLabel("Why").fill("Typo");
    await adjust.getByRole("button", { name: "Save" }).click();
    await expect(adjust.getByText("At most 153 can be taken off")).toBeVisible();
    await adjust.getByLabel("Points to add or take off").fill("-3");
    await adjust.getByRole("button", { name: "Save" }).click();
    await expect(page.getByTestId("loyalty-balance")).toHaveText("150 points");
    await expect(entries.nth(0)).toContainText("Adjusted");
    await expect(entries.nth(0)).toContainText("Typo");
  });

  test("with loyalty off, the till doesn't offer points even to a client who has some", async ({ page }) => {
    const s = await salon(page);
    await s.send("put", "/loyalty-settings", { enabled: true, earnPerUnit: "1", pointValue: "0.05", minRedeem: 0, maxRedeemPct: 100 });
    await s.send("post", `/clients/${s.client.id}/loyalty`, { points: 400, note: "Welcome" });
    await s.send("put", "/loyalty-settings", { enabled: false, earnPerUnit: "1", pointValue: "0.05", minRedeem: 0, maxRedeemPct: 100 });
    const pay = await chargeCutFor(page);
    await expect(pay.getByLabel("Way of paying 1").locator("option")).toHaveText(["Cash", "Card", "Bank transfer", "Gift card"]);
    await expect(pay.getByTestId("client-points")).toHaveCount(0);
    await expect(pay.getByRole("button", { name: "Points" })).toHaveCount(0);
  });
});
