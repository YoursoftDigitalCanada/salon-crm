// Phase 14 Activity page (GET /activity): what the salon did shows with the theme's titles, filters by type and text,
// the API failing says so; the front desk has no Activity page.
import { expect, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("a lead and a task show up; type and text filters narrow the feed", async ({ page }) => {
  const o = await registerOwner(page);
  const headers = { authorization: `Bearer ${o.token}`, origin: WEB };
  expect((await page.request.post(`${API}/leads`, { headers, data: { name: "Rhea Kapoor" } })).status()).toBe(201);
  expect((await page.request.post(`${API}/tasks`, { headers, data: { title: "Confirm Rhea's trial" } })).status()).toBe(201);
  await page.goto(`${WEB}/activity`);
  const feed = page.locator(".ac-feed");
  await expect(feed.getByText("Lead created")).toBeVisible({ timeout: 15_000 });
  await expect(feed.getByText("Task created")).toBeVisible();
  await feed.getByRole("tab", { name: "Leads" }).click();
  await expect(feed.getByText("Task created")).toHaveCount(0);
  await expect(feed.getByText("Lead created")).toBeVisible();
  await feed.getByPlaceholder("Search activity…").fill("nothing-like-this");
  await expect(feed.getByText(/No activity matches/)).toBeVisible();
});

test("the API failing shows the error", async ({ page }) => {
  await registerOwner(page);
  await page.route(/\/api\/v1\/activity\?/, (r) => r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL", message: "QA outage" } }) }));
  await page.goto(`${WEB}/activity`);
  await expect(page.getByText("Activity couldn't be loaded")).toBeVisible({ timeout: 15_000 });
});
