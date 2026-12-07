// The booking site's addresses (PLAN.md §2D, §7 "tenant by slug/host"). The Phase 0 shell showed the slug; since Phase 7
// it loads the salon itself, so these check the real page.
import { expect, test } from "@playwright/test";

test("booking app shows the salon from /b/{slug}", async ({ page }) => {
  await page.goto("http://localhost:4174/b/glow-studio");
  await expect(page.getByTestId("salon-name")).toHaveText("Glow Studio");
});

test("booking app root without a slug explains what to do", async ({ page }) => {
  await page.goto("http://localhost:4174/");
  await expect(page.getByTestId("no-salon")).toBeVisible();
});

test.describe("slug edge cases", () => {
  for (const bad of ["/b/", "/b/has space", "/b/../etc", "/b/a/b", "/b/-x"]) {
    test(`invalid path ${bad} does not render a salon`, async ({ page }) => {
      await page.goto(`http://localhost:4174${bad}`);
      await expect(page.getByTestId("no-salon")).toBeVisible();
      await expect(page.getByTestId("salon-name")).toHaveCount(0);
    });
  }
  test("a slug no salon has is a friendly not-found", async ({ page }) => {
    await page.goto("http://localhost:4174/b/no-such-salon-here");
    await expect(page.getByTestId("salon-missing")).toBeVisible();
  });
  test("the slug is read in any case", async ({ page }) => {
    await page.goto("http://localhost:4174/b/GLOW-STUDIO");
    await expect(page.getByTestId("salon-name")).toHaveText("Glow Studio");
  });
});
