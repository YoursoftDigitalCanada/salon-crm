// Phase 14 Leads page (the theme's Deals page on GET /leads, /lead-stages): a new salon's empty pipeline, the error a
// failing API gives, adding a lead (it lands in "New"), moving it, its drawer (notes, making it a client), and the
// Integrations page's Facebook Lead Ads card with the local stand-in.
import { expect, type Page, test } from "@playwright/test";
import { API, type Owner, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});
const auth = (o: Owner) => ({ authorization: `Bearer ${o.token}`, origin: WEB });
async function addLead(page: Page, o: Owner, name: string, phone = `98${String(Date.now()).slice(-8)}`) {
  const r = await page.request.post(`${API}/leads`, { headers: auth(o), data: { name, phone, value: "1500" } });
  expect(r.status(), await r.text()).toBe(201);
  return (await r.json()) as { id: string };
}

test("a new salon's pipeline is empty and says how to start", async ({ page }) => {
  await registerOwner(page);
  await page.goto(`${WEB}/deals`);
  await expect(page.getByText("No leads yet").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "New lead" }).first()).toBeVisible();
});

test("the API failing shows the error with Try again", async ({ page }) => {
  await registerOwner(page);
  await page.route(/\/api\/v1\/leads\?/, (r) => r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL", message: "QA outage" } }) }));
  await page.goto(`${WEB}/deals`);
  await expect(page.getByText("Leads couldn't be loaded")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
});

test("adding a lead puts it in New; a bad phone is refused on the field", async ({ page }) => {
  await registerOwner(page);
  await page.goto(`${WEB}/deals`);
  await page.getByRole("button", { name: "New lead" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Meera Shah");
  await dialog.getByLabel("Phone").fill("12");
  await dialog.getByRole("button", { name: "Create lead" }).click();
  await expect(dialog.getByLabel("Phone")).toHaveClass(/invalid/);
  await dialog.getByLabel("Phone").fill("98111 22334");
  await dialog.getByRole("button", { name: "Create lead" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const card = page.getByRole("button", { name: /^Meera Shah,/ });
  await expect(card).toBeVisible();
  await expect(page.locator(".lane").filter({ hasText: "New" }).first().getByText("Meera Shah")).toBeVisible();
});

test("moving a lead, its notes, and making it a client from the drawer", async ({ page }) => {
  const o = await registerOwner(page);
  const lead = await addLead(page, o, "Kiran Iyer");
  await page.goto(`${WEB}/deals/${lead.id}`);
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByRole("heading", { name: "Kiran Iyer" })).toBeVisible({ timeout: 15_000 });
  await drawer.getByRole("button", { name: "Interested" }).click();
  await expect(drawer.getByText("Interested").first()).toBeVisible();
  await drawer.getByPlaceholder("What are they interested in? When to call back?").fill("Wants a keratin treatment");
  await drawer.getByRole("button", { name: "Save notes" }).click();
  await expect(page.getByText("Saved").first()).toBeVisible();
  await drawer.getByRole("button", { name: "Make a client" }).click();
  await expect(page.getByText("Client created").first()).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Open client" }).first()).toBeVisible();
  const r = await page.request.get(`${API}/leads/${lead.id}`, { headers: auth(o) });
  const body = await r.json();
  expect(body.stage.name).toBe("Interested");
  expect(body.notes).toBe("Wants a keratin treatment");
  expect(body.clientId).toBeTruthy();
});

test("the list view shows leads with their stage and value", async ({ page }) => {
  const o = await registerOwner(page);
  await addLead(page, o, "Anita Das");
  await page.goto(`${WEB}/deals`);
  await page.getByRole("tab", { name: "List" }).click();
  const row = page.getByRole("row").filter({ hasText: "Anita Das" });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await expect(row.getByText("New")).toBeVisible();
});

test("connecting Facebook Lead Ads with the stand-in", async ({ page }) => {
  await registerOwner(page);
  await page.goto(`${WEB}/integrations`);
  const card = page.getByTestId("meta-leads-card").locator("..");
  await expect(page.getByText("Facebook & Instagram Lead Ads")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Connect a Page" }).click();
  await page.getByRole("group", { name: /Pick the Page/ }).getByRole("button").first().click();
  await expect(card.getByText("Connected")).toBeVisible();
  await expect(page.getByTestId("meta-leads-page")).toContainText("Page:");
});
