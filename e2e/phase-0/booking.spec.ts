import { expect, test } from "@playwright/test";

test("booking app shows the salon from /b/{slug}", async ({ page }) => {
  await page.goto("http://localhost:4174/b/glow-studio");
  await expect(page.getByTestId("salon-slug")).toHaveText("Salon: glow-studio");
});

test("booking app root without a slug explains what to do", async ({ page }) => {
  await page.goto("http://localhost:4174/");
  await expect(page.getByTestId("no-salon")).toBeVisible();
});

test.describe("slug edge cases", () => {
  for (const bad of ["/b/", "/b/UPPER", "/b/has space", "/b/../etc", "/b/a/b"]) {
    test(`invalid path ${bad} does not render a salon`, async ({ page }) => {
      await page.goto(`http://localhost:4174${bad}`);
      await expect(page.getByTestId("salon-slug")).toHaveCount(0);
    });
  }
});
