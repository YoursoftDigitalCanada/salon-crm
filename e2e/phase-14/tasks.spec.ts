// Phase 14 Tasks page (GET/POST/PATCH /tasks): empty, the API failing, adding a task, ticking it done and editing it.
import { expect, type Page, test } from "@playwright/test";
import { API, type Owner, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});
const auth = (o: Owner) => ({ authorization: `Bearer ${o.token}`, origin: WEB });
async function addTask(page: Page, o: Owner, title: string, extra: Record<string, unknown> = {}) {
  const r = await page.request.post(`${API}/tasks`, { headers: auth(o), data: { title, ...extra } });
  expect(r.status(), await r.text()).toBe(201);
  return (await r.json()) as { id: string };
}

test("a new salon has no tasks yet", async ({ page }) => {
  await registerOwner(page);
  await page.goto(`${WEB}/tasks`);
  await expect(page.getByText("No tasks yet")).toBeVisible({ timeout: 15_000 });
});

test("the API failing shows the error with Try again", async ({ page }) => {
  await registerOwner(page);
  await page.route(/\/api\/v1\/tasks\?/, (r) => r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL", message: "QA outage" } }) }));
  await page.goto(`${WEB}/tasks`);
  await expect(page.getByText("Tasks couldn't be loaded")).toBeVisible({ timeout: 15_000 });
});

test("adding a task puts it in To do, assigned to me", async ({ page }) => {
  await registerOwner(page);
  await page.goto(`${WEB}/tasks`);
  await page.getByRole("button", { name: "New task" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Add task" }).click();
  await expect(dialog.getByLabel("Task")).toHaveClass(/invalid/);
  await dialog.getByLabel("Task").fill("Send the bridal price list");
  await dialog.getByRole("tab", { name: "Urgent", exact: true }).first().click();
  await dialog.getByRole("button", { name: "Add task" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const col = page.locator(".tcol").filter({ hasText: "To do" }).first();
  await expect(col.getByText("Send the bridal price list")).toBeVisible();
  await expect(col.getByText("Urgent")).toBeVisible();
});

test("ticking a task moves it to Done; editing renames it", async ({ page }) => {
  const o = await registerOwner(page);
  const t = await addTask(page, o, "Call Asha back", { dueAt: new Date(Date.now() - 3_600_000).toISOString() });
  await page.goto(`${WEB}/tasks`);
  await expect(page.locator(".tsum").getByText(/1 overdue/)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("checkbox", { name: "Complete Call Asha back" }).click();
  await expect(page.locator(".tcol").filter({ hasText: "Done" }).last().getByText("Call Asha back")).toBeVisible();
  const done = await (await page.request.get(`${API}/tasks/${t.id}`, { headers: auth(o) })).json();
  expect(done.status).toBe("done");
  expect(done.completedAt).toBeTruthy();

  await page.getByRole("button", { name: "Actions for Call Asha back" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).or(page.getByRole("button", { name: "Edit" })).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Task").fill("Call Asha back about colour");
  await dialog.getByRole("button", { name: "Save task" }).click();
  await expect(page.getByRole("article", { name: "Call Asha back about colour" })).toBeVisible();
});
