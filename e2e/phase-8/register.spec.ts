// Phase 8 cash register (PLAN.md §2G "day-end cash register close (Z-report)"; acceptance #6): the front desk opens the
// drawer with a float, a cash and a card sale are rung up at the till, change comes in from the bank and petty cash
// goes out (more than the drawer holds is refused), then the drawer is counted: the screen says over or short before
// closing, and the closed register's Z-report adds up by way of paying, with the sales, their tax and the difference.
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

test.describe("cash register", () => {
  test("open with a float, sales, cash in and out, count the drawer short; the Z-report keeps it all", async ({ page }) => {
    const s = await salon(page);
    await page.goto(`${WEB}/pos`);
    await page.getByRole("button", { name: "Cash register" }).click();
    await expect(page).toHaveURL(`${WEB}/pos/register`);
    await expect(page.getByText("The register is closed")).toBeVisible();
    await expect(page.getByText("No closed registers yet")).toBeVisible();

    // A float that isn't an amount is caught; then 200.
    const open = page.getByRole("form", { name: "Open the register" });
    await open.getByLabel("Float").fill("2OO");
    await open.getByRole("button", { name: "Open the register" }).click();
    await expect(open.getByText("Up to 2 decimals")).toBeVisible();
    await open.getByLabel("Float").fill("200");
    await open.getByRole("button", { name: "Open the register" }).click();
    const drawer = page.locator(".pos-register-card", { hasText: "The register is open" });
    await expect(drawer.getByTestId("expected")).toHaveText(/200\.00/);

    // Two sales at the till: 56.50 in cash, 56.50 by card (Ontario HST 13 % on 50).
    await s.post("/sales", { items: [{ type: "service", refId: s.cut.id }], payments: [{ method: "cash", amount: "60" }] });
    await s.post("/sales", { items: [{ type: "service", refId: s.cut.id }], payments: [{ method: "card", amount: "56.50" }] });
    // Rung up at another till: the drawer here updates by itself.
    await expect(drawer.getByTestId("expected")).toHaveText(/256\.50/);

    // Change in from the bank; petty cash out; more than the drawer holds is refused.
    await drawer.getByRole("button", { name: "Cash in" }).click();
    let dialog = page.getByRole("dialog", { name: "Put cash in" });
    await dialog.getByLabel("Amount").fill("20");
    await dialog.getByRole("button", { name: "Put cash in" }).click();
    await expect(dialog.getByText("Required")).toBeVisible();
    await dialog.getByLabel("Why").fill("Change from the bank");
    await dialog.getByRole("button", { name: "Put cash in" }).click();
    await expect(dialog).toBeHidden();
    await expect(drawer.getByTestId("expected")).toHaveText(/276\.50/);

    await drawer.getByRole("button", { name: "Cash out" }).click();
    dialog = page.getByRole("dialog", { name: "Take cash out" });
    await expect(dialog).toContainText(/276\.50 should be in the drawer now/);
    await dialog.getByLabel("Amount").fill("1000");
    await dialog.getByLabel("Why").fill("Bank deposit");
    await dialog.getByRole("button", { name: "Take cash out" }).click();
    await expect(dialog.getByText(/Only 276\.50 should be in the drawer/)).toBeVisible();
    await dialog.getByLabel("Amount").fill("15");
    await dialog.getByLabel("Why").fill("Paid the window cleaner");
    await dialog.getByRole("button", { name: "Take cash out" }).click();
    await expect(dialog).toBeHidden();
    await expect(drawer.getByTestId("expected")).toHaveText(/261\.50/);
    const moves = page.getByRole("list", { name: "Cash put in and taken out" });
    await expect(moves.getByRole("listitem")).toHaveCount(2);
    await expect(moves).toContainText("Paid the window cleaner");

    // Today so far, by way of paying.
    const z = page.getByTestId("z-report").first();
    await expect(z.getByRole("row", { name: /Cash 1/ })).toContainText(/56\.50/);
    await expect(z.getByRole("row", { name: /Card 1/ })).toContainText(/56\.50/);
    await expect(z).toContainText(/HST 13 %/);

    // Count the drawer: over, even, then 5 short; close.
    await drawer.getByRole("button", { name: "Close the register" }).click();
    dialog = page.getByRole("dialog", { name: "Close the register" });
    await dialog.getByLabel("Cash counted").fill("270");
    await expect(dialog.getByTestId("over-short")).toHaveText(/8\.50 over/);
    await dialog.getByLabel("Cash counted").fill("261.50");
    await expect(dialog.getByTestId("over-short")).toHaveText("The drawer balances");
    await dialog.getByLabel("Cash counted").fill("256.50");
    await expect(dialog.getByTestId("over-short")).toHaveText(/5\.00 short/);
    await dialog.getByLabel("Note").fill("A five went missing");
    await dialog.getByRole("button", { name: "Close and keep the Z-report" }).click();

    const report = page.getByRole("dialog", { name: "Z-report" });
    await expect(report.getByTestId("difference")).toHaveText(/-.*5\.00/);
    await expect(report).toContainText("A five went missing");
    await expect(report).toContainText(/Cash counted\s*.*256\.50/);
    await report.getByRole("button", { name: "Done" }).click();

    // Closed: ready to open again; the day is in the list, short by 5, and opens its Z-report again.
    await expect(page.getByText("The register is closed")).toBeVisible();
    const row = page.getByRole("list", { name: "Closed registers" }).getByTestId("register-row");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("2 sales");
    await expect(row).toContainText(/-.*5\.00/);
    await row.click();
    await expect(page.getByRole("dialog", { name: "Z-report" }).getByTestId("difference")).toHaveText(/-.*5\.00/);

    const api = await (await page.request.get(`${API}/register-sessions?status=closed`, { headers: s.headers })).json();
    expect(api.data[0]).toMatchObject({ status: "closed", openingCash: "200.00", closingCash: "256.50", expectedCash: "261.50", difference: "-5.00", note: "A five went missing" });
  });

  test("another till opens the register: this one shows it open straight away", async ({ page }) => {
    const s = await salon(page);
    await page.goto(`${WEB}/pos/register`);
    await expect(page.getByRole("form", { name: "Open the register" })).toBeVisible();
    await s.post("/register-sessions", { openingCash: "100" });
    await expect(page.getByRole("form", { name: "Open the register" })).toHaveCount(0);
    await expect(page.locator(".pos-register-card", { hasText: "The register is open" }).getByTestId("expected")).toHaveText(/100\.00/);
    // Opening it again from here is refused by the API: one open register per branch.
    const again = await page.request.post(`${API}/register-sessions`, { headers: s.headers, data: { openingCash: "50" } });
    expect([again.status(), (await again.json()).error.code]).toEqual([409, "REGISTER_OPEN"]);
  });
});
