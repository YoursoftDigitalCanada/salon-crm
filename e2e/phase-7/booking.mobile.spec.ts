// Phase 7 on a phone: the whole booking fits a narrow screen and books.
import { expect, test } from "@playwright/test";
import { BOOK, DAY, phone, salon } from "./fixtures";

test("books on a phone", async ({ page }) => {
  const s = await salon(page);
  await page.goto(`${BOOK}/b/${s.slug}`);
  await page.getByTestId("service").filter({ hasText: "Cut" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByTestId("staff-any").click();
  await page.locator(`[data-day="${DAY}"]`).scrollIntoViewIfNeeded();
  await page.locator(`[data-day="${DAY}"]`).click();
  await page.getByTestId("slot").first().click();
  await page.getByLabel("First name").fill("Ann");
  await page.getByLabel("Phone").fill(phone());
  await page.getByTestId("confirm").click();
  await expect(page.getByTestId("done")).toBeVisible();
  // nothing sticks out sideways
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
