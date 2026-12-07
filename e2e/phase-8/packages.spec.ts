// Phase 8 packages (PLAN.md §2G "memberships/packages (prepaid N sessions)"): the owner makes a package (so many
// sessions of which services, for one price, used within so many days); the front desk sells it at the till to a
// chosen client (never to a walk-in), and on a later visit a session comes off it: the line costs nothing and takes no
// discount. The client's profile shows what's left; a package with no sessions of a service left can't pay for it.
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
  const blow = await post("/services", { name: "Blow-dry", durationMin: 30, price: "40" });
  const cut = await post("/services", { name: "Cut", durationMin: 30, price: "50" });
  const client = await post("/clients", { firstName: "Mira", lastName: "Shah" });
  return { ...o, headers, blow, cut, client };
}

async function pickMira(page: Page) {
  await page.getByPlaceholder("Find a client (name or phone)").fill("Mira");
  await page.getByRole("list", { name: "Clients found" }).getByRole("button", { name: /Mira Shah/ }).click();
  await expect(page.getByTestId("pos-client")).toContainText("Mira Shah");
}

test.describe("packages", () => {
  test("made by the owner, sold to a client, a session used on the next visit", async ({ page }) => {
    const s = await salon(page);

    // Making it: a bad number of days, the same service twice and an empty name are each refused.
    await page.goto(`${WEB}/pos`);
    await page.getByRole("button", { name: "Packages", exact: true }).click();
    await expect(page).toHaveURL(/\/pos\/packages$/);
    await page.getByRole("button", { name: "New package" }).click();
    const form = page.getByRole("form", { name: "New package" });
    await form.getByLabel("Price", { exact: true }).fill("120");
    await form.getByLabel("Service 1", { exact: true }).selectOption({ label: "Blow-dry" });
    await form.getByLabel("Times for service 1").fill("2");
    await form.getByRole("button", { name: "Add a service" }).click();
    await form.getByLabel("Service 2", { exact: true }).selectOption({ label: "Blow-dry" });
    await form.getByLabel("Days to use it", { exact: true }).fill("ninety");
    await page.getByRole("button", { name: "Make package" }).click();
    await expect(form.getByText("A whole number of days")).toBeVisible();
    await form.getByLabel("Days to use it", { exact: true }).fill("90");
    await page.getByRole("button", { name: "Make package" }).click();
    await expect(form.getByText("Required")).toBeVisible();
    await form.getByLabel("Name", { exact: true }).fill("Blow-dry bundle");
    await page.getByRole("button", { name: "Make package" }).click();
    await expect(form.getByText("Already in this package")).toBeVisible();
    await form.getByLabel("Service 2", { exact: true }).selectOption({ label: "Cut" });
    await page.getByRole("button", { name: "Make package" }).click();
    const row = page.getByTestId("package-row");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("2 × Blow-dry, 1 × Cut");
    await expect(row).toContainText("Use within 90 days");
    await expect(row).toContainText("worth CA$130.00");
    await expect(row).toContainText("0 sold");

    // Selling it: not to a walk-in.
    await page.getByRole("button", { name: "Back to checkout" }).click();
    await page.getByRole("tab", { name: "Packages", exact: true }).click();
    await page.getByRole("list", { name: "Packages" }).getByRole("button", { name: /Blow-dry bundle/ }).click();
    const line = page.getByRole("listitem", { name: "Blow-dry bundle" });
    await expect(line).toBeVisible();
    await expect(page.getByText("Choose the client: a package becomes theirs once paid.").first()).toBeVisible();
    await expect(page.getByRole("button", { name: /^Charge/ })).toBeDisabled();
    await expect(line.getByRole("button", { name: "Discount" })).toHaveCount(0);
    await expect(line.getByLabel("Stylist for Blow-dry bundle")).toHaveCount(0);
    await pickMira(page);
    // 120 + 13 % HST.
    await page.getByRole("button", { name: /Charge .*135\.60/ }).click();
    let pay = page.getByRole("dialog");
    await pay.getByLabel("Way of paying 1").selectOption("card");
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText("Sale complete")).toBeVisible();

    // Next visit: two blow-dries, the package pays for both; a third isn't on it.
    await page.goto(`${WEB}/pos`);
    await pickMira(page);
    await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Blow-dry/ }).click();
    const blow = page.getByRole("listitem", { name: "Blow-dry" });
    const use = blow.getByLabel("Pay for Blow-dry with a package");
    await expect(use.locator("option")).toHaveText(["Not from a package", "From Blow-dry bundle (2 left)"]);
    await blow.getByRole("button", { name: "Discount" }).click();
    await expect(blow.getByRole("group", { name: "Discount on Blow-dry" })).toHaveCount(1);
    await use.selectOption({ label: "From Blow-dry bundle (2 left)" });
    // A session from a package takes no discount.
    await expect(blow.getByRole("button", { name: "Discount" })).toHaveCount(0);
    await expect(blow.getByRole("group", { name: "Discount on Blow-dry" })).toHaveCount(0);
    await blow.getByRole("button", { name: "One more" }).click();
    await expect(page.getByRole("button", { name: /Charge .*0\.00/ })).toBeEnabled();
    await blow.getByRole("button", { name: "One more" }).click();
    await expect(page.getByText("Only 2 left on this package")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Charge/ })).toBeDisabled();
    await blow.getByRole("button", { name: "One less" }).click();
    await page.getByRole("button", { name: /Charge .*0\.00/ }).click();
    pay = page.getByRole("dialog");
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText("Sale complete")).toBeVisible();

    // The profile: blow-dries used up, the cut still there; the package counted as sold once.
    await page.goto(`${WEB}/contacts/${s.client.id}`);
    await page.getByRole("tablist", { name: "Profile sections" }).getByRole("tab", { name: "Packages" }).click();
    const owned = page.getByTestId("client-package");
    await expect(owned).toHaveCount(1);
    await expect(owned).toContainText("Blow-dry bundle");
    await expect(owned).toContainText("In use");
    await expect(owned).toContainText("INV-000001");
    await expect(owned.getByTestId("package-left")).toHaveText(["Blow-dry: 0 of 2 left", "Cut: 1 of 1 left"]);

    // At the till, a used-up service offers the package no more.
    await page.goto(`${WEB}/pos`);
    await pickMira(page);
    await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Blow-dry/ }).click();
    await expect(page.getByRole("listitem", { name: "Blow-dry" }).getByLabel("Pay for Blow-dry with a package").locator("option")).toHaveText(["Not from a package", "From Blow-dry bundle (0 left)"]);
    await expect(page.getByRole("listitem", { name: "Blow-dry" }).getByRole("option", { name: "From Blow-dry bundle (0 left)" })).toBeDisabled();

    // What the API kept: the package sale taxed, the session sale free.
    const list = await (await page.request.get(`${API}/sales`, { headers: s.headers })).json();
    expect(list.data.map((x: { total: string; taxTotal: string; status: string }) => [x.total, x.taxTotal, x.status])).toEqual([
      ["0.00", "0.00", "paid"],
      ["135.60", "15.60", "paid"],
    ]);
  });
});
