// QA edge cases for Phase 14's pages (Dev A): lead, task and activity text holding HTML shows as text (nothing runs),
// the ⌘K palette (opened from the keyboard, grouped results, Enter / arrow keys open the hit), and error states when
// the API answers 500 (the stages list on Leads, Try again recovering on Tasks, an HTML error message on Activity).
import { expect, type Page, test } from "@playwright/test";
import { API, type Owner, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});
const auth = (o: Owner) => ({ authorization: `Bearer ${o.token}`, origin: WEB });
const HTML = `<img src=x onerror="window.__qaXss=1">Rogue <b>Bold</b>`;
const fail500 = (message = "QA outage") => ({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL", message } }) });

async function noInjectedMarkup(page: Page) {
  expect(await page.evaluate(() => (window as unknown as { __qaXss?: number }).__qaXss)).toBeUndefined();
  await expect(page.locator('img[src="x"]')).toHaveCount(0);
  await expect(page.locator("b", { hasText: /^Bold$/ })).toHaveCount(0);
}

test("a lead and a task whose text holds HTML show it as text on Leads, Tasks, Activity and in search", async ({ page }) => {
  const o = await registerOwner(page);
  const l = await page.request.post(`${API}/leads`, { headers: auth(o), data: { name: HTML, notes: HTML, serviceInterest: HTML } });
  expect(l.status(), await l.text()).toBe(201);
  const lead = (await l.json()) as { id: string };
  const t = await page.request.post(`${API}/tasks`, { headers: auth(o), data: { title: HTML, description: HTML } });
  expect(t.status(), await t.text()).toBe(201);

  await page.goto(`${WEB}/deals`);
  await expect(page.getByText(HTML).first()).toBeVisible({ timeout: 15_000 });
  await noInjectedMarkup(page);

  await page.goto(`${WEB}/deals/${lead.id}`);
  await expect(page.getByRole("dialog").getByText(HTML).first()).toBeVisible({ timeout: 15_000 });
  await noInjectedMarkup(page);

  await page.goto(`${WEB}/tasks`);
  await expect(page.getByText(HTML).first()).toBeVisible({ timeout: 15_000 });
  await noInjectedMarkup(page);

  await page.goto(`${WEB}/activity`);
  await expect(page.locator(".ac-feed").getByText(HTML).first()).toBeVisible({ timeout: 15_000 });
  await noInjectedMarkup(page);

  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Search and commands" });
  await palette.getByLabel("Search").fill("Rogue");
  await expect(palette.getByText(HTML).first()).toBeVisible({ timeout: 10_000 });
  await noInjectedMarkup(page);
});

test("⌘K opens the palette from the keyboard; results are grouped; Enter and ↓ Enter open the hits", async ({ page }) => {
  const o = await registerOwner(page);
  const tag = `Quasimodo${Date.now().toString(36)}`;
  const c = await page.request.post(`${API}/clients`, { headers: auth(o), data: { firstName: tag, lastName: "Client", phone: `+9197${String(Date.now()).slice(-8)}` } });
  expect(c.status(), await c.text()).toBe(201);
  const client = (await c.json()) as { id: string };
  const l = await page.request.post(`${API}/leads`, { headers: auth(o), data: { name: `${tag} Lead` } });
  expect(l.status()).toBe(201);
  const lead = (await l.json()) as { id: string };
  const t = await page.request.post(`${API}/tasks`, { headers: auth(o), data: { title: `${tag} task` } });
  expect(t.status()).toBe(201);

  await page.goto(`${WEB}/dashboard`);
  await expect(page.getByRole("button", { name: /Search or type a command/ })).toBeVisible({ timeout: 15_000 });
  const palette = page.getByRole("dialog", { name: "Search and commands" });
  await expect(palette).toHaveCount(0);
  await page.keyboard.press("Meta+k");
  if ((await palette.count()) === 0) await page.keyboard.press("Control+k");
  await expect(palette).toBeVisible();
  await expect(palette.getByLabel("Search")).toBeFocused();
  await page.keyboard.type(tag.toLowerCase());
  await expect(palette.getByRole("heading", { name: "Clients" })).toBeVisible({ timeout: 10_000 });
  await expect(palette.getByRole("heading", { name: "Leads" })).toBeVisible();
  await expect(palette.getByRole("heading", { name: "Tasks" })).toBeVisible();
  // the groups come in order, each hit under its own heading
  const headings = await palette.locator("h6").allTextContents();
  expect(headings.indexOf("Clients")).toBeLessThan(headings.indexOf("Leads"));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/contacts/${client.id}`));
  await expect(palette).toHaveCount(0);

  await page.keyboard.press("Control+k");
  await expect(palette).toBeVisible();
  await page.keyboard.type(tag.toLowerCase());
  await expect(palette.getByRole("heading", { name: "Leads" })).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/deals/${lead.id}`));
  await expect(palette).toHaveCount(0);
  await expect(page.getByRole("dialog").getByRole("heading", { name: `${tag} Lead` })).toBeVisible({ timeout: 15_000 });

  // ⌘K works over the lead drawer too
  await page.keyboard.press("Control+k");
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
});

test("Leads: the stages list failing (500) shows the error with Try again", async ({ page }) => {
  await registerOwner(page);
  await page.route(/\/api\/v1\/lead-stages/, (r) => r.fulfill(fail500()));
  await page.goto(`${WEB}/deals`);
  await expect(page.getByText("Leads couldn't be loaded")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
});

test("Leads: Try again after a 500 shows the leads once the API is back", async ({ page }) => {
  const o = await registerOwner(page);
  expect((await page.request.post(`${API}/leads`, { headers: auth(o), data: { name: "Back Again Lead" } })).status()).toBe(201);
  let down = true;
  await page.route(/\/api\/v1\/leads\?/, (r) => (down ? r.fulfill(fail500()) : r.continue()));
  await page.goto(`${WEB}/deals`);
  await expect(page.getByText("Leads couldn't be loaded")).toBeVisible({ timeout: 20_000 });
  down = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("Leads couldn't be loaded")).toHaveCount(0);
  await expect(page.getByText("Back Again Lead").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("No leads yet")).toHaveCount(0);
});

test("Tasks: Try again after a 500 shows the tasks once the API is back", async ({ page }) => {
  const o = await registerOwner(page);
  expect((await page.request.post(`${API}/tasks`, { headers: auth(o), data: { title: "Back Again Task" } })).status()).toBe(201);
  let down = true;
  await page.route(/\/api\/v1\/tasks\?/, (r) => (down ? r.fulfill(fail500()) : r.continue()));
  await page.goto(`${WEB}/tasks`);
  await expect(page.getByText("Tasks couldn't be loaded")).toBeVisible({ timeout: 20_000 });
  down = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("Back Again Task").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Tasks couldn't be loaded")).toHaveCount(0);
});

test("Activity: a 500 whose message holds HTML shows it as text", async ({ page }) => {
  await registerOwner(page);
  await page.route(/\/api\/v1\/activity\?/, (r) => r.fulfill(fail500(HTML)));
  await page.goto(`${WEB}/activity`);
  await expect(page.getByText("Activity couldn't be loaded")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(HTML).first()).toBeVisible();
  await noInjectedMarkup(page);
});
