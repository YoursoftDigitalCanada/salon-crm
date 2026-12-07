// Phase 9 low-stock alert (PLAN.md acceptance #8, review log #37): a product used down to its low-stock level rings the
// owner's bell and sends them an email; the notification opens the product, and reading it clears the bell.
import { expect, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("a product used down to its level rings the bell and sends an email; the alert opens the product", async ({ page }) => {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
  const r = await page.request.post(`${API}/inventory/products`, { headers, data: { name: "Argan oil", sellPrice: "20", lowStockThreshold: 5, openingStock: "6" } });
  expect(r.ok()).toBe(true);
  const oil = (await r.json()) as { id: string };

  await page.goto(`${WEB}/inventory/${oil.id}`);
  const bell = page.getByRole("button", { name: /^Notifications/ });
  await expect(bell).toHaveAccessibleName("Notifications");

  // Used 1: 5 left, at the level.
  const form = page.getByRole("form", { name: "Change stock" });
  await form.getByRole("tab", { name: "Used", exact: true }).click();
  await form.getByLabel(/^How many/).fill("1");
  await form.locator('button[type="submit"]').click();
  await expect(page.getByTestId("branch-stock")).toContainText("Low");
  await expect(bell).toHaveAccessibleName("Notifications, 1 unread");

  // The email to the owner.
  let mail: { subject: string } | undefined;
  for (let i = 0; i < 100 && !mail; i++) {
    mail = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(o.email)}&kind=low_stock`)).json()).data[0];
    if (!mail) await page.waitForTimeout(50);
  }
  expect(mail?.subject).toMatch(/^Argan oil is running low at /);

  // The notification: open it from somewhere else; it goes to the product and is read.
  await page.goto(`${WEB}/inventory/orders`);
  await bell.click();
  const note = page.getByRole("button", { name: /Argan oil is running low/ });
  await expect(note).toContainText(/5 pcs left at .+ \(low at 5\)/);
  await note.click();
  await expect(page).toHaveURL(`${WEB}/inventory/${oil.id}`);
  await expect(bell).toHaveAccessibleName("Notifications");
});
