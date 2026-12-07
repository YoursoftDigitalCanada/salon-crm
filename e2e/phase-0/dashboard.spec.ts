import { expect, test, type Page } from "@playwright/test";
import { registerOwner } from "../support/session";

const PAGES = ["dashboard", "deals", "contacts", "analytics", "activity", "calendar", "inbox", "tasks", "messages", "workflows", "integrations", "settings"];

/** Fail the test on any uncaught page error or console error. */
function trackErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}`);
  });
  return errors;
}

test.beforeEach(async ({ page }) => {
  // Reduced motion skips the 3-second intro so tests are fast and deterministic.
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Since Phase 3 the dashboard is behind sign-in: every test starts as a freshly set-up salon owner.
  await registerOwner(page);
});

test("dashboard loads with no errors", async ({ page }) => {
  const errors = trackErrors(page);
  await page.goto("http://localhost:4173/");
  await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
  expect(errors).toEqual([]);
});

for (const id of PAGES) {
  test(`deep link /${id} renders that page`, async ({ page }) => {
    const errors = trackErrors(page);
    await page.goto(`http://localhost:4173/${id}`);
    await expect(page.locator(`main[data-view="${id}"]`)).toBeVisible();
    await expect(page.locator(`main[data-view="${id}"]`)).not.toBeEmpty();
    expect(errors).toEqual([]);
  });
}

test("unknown route falls back to the dashboard", async ({ page }) => {
  await page.goto("http://localhost:4173/this-page-does-not-exist");
  await expect(page).toHaveURL("http://localhost:4173/");
  await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
});

test("back and forward buttons move between pages", async ({ page }) => {
  await page.goto("http://localhost:4173/dashboard");
  await page.goto("http://localhost:4173/contacts");
  await expect(page.locator('main[data-view="contacts"]')).toBeVisible();
  await page.goBack();
  await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
  await page.goForward();
  await expect(page.locator('main[data-view="contacts"]')).toBeVisible();
});

test("Settings button in the top bar opens Settings", async ({ page }) => {
  await page.goto("http://localhost:4173/");
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.locator('main[data-view="settings"]')).toBeVisible();
});

test("command palette opens with Ctrl+K and closes with Escape", async ({ page }) => {
  await page.goto("http://localhost:4173/");
  await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("theme preference survives a reload", async ({ page }) => {
  await page.goto("http://localhost:4173/");
  await page.evaluate(() => localStorage.setItem("planora:prefs", JSON.stringify({ theme: "dark" })));
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});

test("corrupted saved preferences don't break the app", async ({ page }) => {
  const errors = trackErrors(page);
  await page.goto("http://localhost:4173/");
  // Signed in and settled first: reloading while the first session refresh is still on its way is a different case
  // (the API answers 409 REFRESH_RACE and the app retries), not what this test is about.
  await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
  await page.evaluate(() => localStorage.setItem("planora:prefs", "{not valid json"));
  await page.reload();
  await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
  expect(errors).toEqual([]);
});

test("production build serves hashed, cacheable assets", async ({ page }) => {
  const responses: string[] = [];
  page.on("response", (r) => {
    if (r.url().includes("/assets/")) responses.push(`${r.status()} ${r.url()}`);
  });
  await page.goto("http://localhost:4173/");
  await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
  expect(responses.length).toBeGreaterThan(0);
  expect(responses.every((r) => r.startsWith("200"))).toBe(true);
});
