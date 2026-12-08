// Phase 14 command palette (⌘K → GET /search): a client and a lead found by name, opening the hit goes to its page;
// a query with nothing says so; salon actions are offered.
import { expect, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("finds a client and a lead and opens them", async ({ page }) => {
  const o = await registerOwner(page);
  const headers = { authorization: `Bearer ${o.token}`, origin: WEB };
  const c = await page.request.post(`${API}/clients`, { headers, data: { firstName: "Zoya", lastName: "Merchant", phone: `+9198${String(Date.now()).slice(-8)}` } });
  expect(c.status()).toBe(201);
  const client = (await c.json()) as { id: string };
  expect((await page.request.post(`${API}/leads`, { headers, data: { name: "Zoya Lead" } })).status()).toBe(201);
  await page.goto(`${WEB}/dashboard`);
  await page.getByRole("button", { name: /Search or type a command/ }).click();
  const palette = page.getByRole("dialog", { name: "Search and commands" });
  await expect(palette.getByText("New task")).toBeVisible();
  await palette.getByLabel("Search").fill("zoya");
  await expect(palette.getByRole("heading", { name: "Clients" })).toBeVisible({ timeout: 10_000 });
  await expect(palette.getByRole("heading", { name: "Leads" })).toBeVisible();
  await palette.getByRole("button", { name: /Zoya Merchant/ }).click();
  await expect(page).toHaveURL(new RegExp(`/contacts/${client.id}`));
});

test("nothing found says so", async ({ page }) => {
  await registerOwner(page);
  await page.goto(`${WEB}/dashboard`);
  await page.getByRole("button", { name: /Search or type a command/ }).click();
  const palette = page.getByRole("dialog", { name: "Search and commands" });
  await palette.getByLabel("Search").fill("qqqxxyyzz");
  await expect(palette.getByText("No results for “qqqxxyyzz”")).toBeVisible({ timeout: 10_000 });
});
