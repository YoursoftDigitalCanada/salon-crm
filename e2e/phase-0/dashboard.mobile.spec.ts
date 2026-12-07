import { expect, test } from "@playwright/test";
import { registerOwner } from "../support/session";

test("dashboard renders on a phone without horizontal scroll", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await registerOwner(page);
  await page.goto("http://localhost:4173/");
  await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
