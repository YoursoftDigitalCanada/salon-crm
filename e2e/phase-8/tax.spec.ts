// Phase 8 sales tax set-up (PLAN.md §0 "Sales tax"): a Canadian salon fills in its province's rates in Settings → Tax
// (GST/HST and the provincial tax, separate defaults for services and products), splits a rate into parts that print
// as their own receipt lines, and its main branch gets the province. An India salon sees neither the presets nor the
// province list.
import { expect, test } from "@playwright/test";
import { registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test.describe("Settings → Tax (Canada)", () => {
  test("province presets: British Columbia gets GST on services, GST + PST on products; the branch is put in BC", async ({ page }) => {
    await registerOwner(page, { timezone: "America/Vancouver" });
    await page.goto(`${WEB}/settings/tax`);
    const list = page.getByRole("list", { name: "Tax rates" });
    const apply = page.getByRole("button", { name: "Set up these rates" });
    await apply.click();
    await expect(page.getByText("Pick a province or territory").last()).toBeVisible();

    const province = page.getByLabel("Province or territory");
    await province.selectOption("QC");
    // Quebec's QST is always on services too: nothing to ask.
    await expect(page.getByLabel(/Also charge .* on services/)).toHaveCount(0);
    await province.selectOption("BC");
    await expect(page.getByLabel("Also charge PST on services")).not.toBeChecked();
    await apply.click();
    await expect(page.getByText("Rates set for British Columbia.")).toBeVisible();

    const gst = list.getByRole("listitem").filter({ hasText: "GST · 5%" });
    const both = list.getByRole("listitem").filter({ hasText: "GST + PST · 12%" });
    await expect(gst.getByText("Default for services", { exact: true })).toBeVisible();
    await expect(both.getByText("Default for products", { exact: true })).toBeVisible();
    await expect(both).toContainText("GST 5% + PST 7% · Added on top of prices");

    // Asked again with PST on services: the GST + PST rate takes both defaults, nothing is doubled.
    await page.getByLabel("Also charge PST on services").check();
    await apply.click();
    await expect(both.getByText("Default for services", { exact: true })).toBeVisible();
    await expect(both.getByText("Default for products", { exact: true })).toBeVisible();
    await expect(list.getByRole("listitem")).toHaveCount(2);

    await page.goto(`${WEB}/settings/branches`);
    await expect(page.getByLabel("Province or territory")).toHaveValue("BC");
  });

  test("a rate split into parts: duplicate codes are refused, the total is the parts added up, a part can be removed", async ({ page }) => {
    await registerOwner(page, { timezone: "America/Toronto" });
    await page.goto(`${WEB}/settings/tax`);
    const list = page.getByRole("list", { name: "Tax rates" });
    const add = page.getByRole("form", { name: "Add tax rate" });
    await add.getByLabel("Name", { exact: true }).fill("GST + QST");
    await add.getByRole("button", { name: "Split into parts (e.g. GST + PST)" }).click();
    for (const [i, code, rate] of [
      [1, "GST", "5"],
      [2, "GST", "9.975"],
    ] as const) {
      await add.getByLabel(`Part ${i} code`).fill(code);
      await add.getByLabel(`Part ${i} name`).fill(code);
      await add.getByLabel(`Part ${i} rate (%)`).fill(rate);
    }
    await expect(add.getByTestId("parts-sum")).toHaveText("14.975");
    await add.getByRole("button", { name: "Add tax rate" }).click();
    await expect(add.getByText("Each part needs its own code")).toBeVisible();
    await add.getByLabel("Part 2 code").fill("QST");
    await add.getByLabel("Part 2 name").fill("QST");
    await add.getByLabel("Prices include this tax").uncheck();
    await add.getByLabel("Use for new products").check();
    await add.getByRole("button", { name: "Add tax rate" }).click();

    const row = list.getByRole("listitem").filter({ hasText: "GST + QST · 14.975%" });
    await expect(row).toContainText("GST 5% + QST 9.975% · Added on top of prices");
    await expect(row.getByText("Default for products", { exact: true })).toBeVisible();

    await row.getByRole("button", { name: "Edit GST + QST" }).click();
    const edit = page.getByRole("form", { name: "Edit GST + QST" });
    await edit.getByRole("button", { name: "Remove part 2" }).click();
    await expect(edit.getByTestId("parts-sum")).toHaveText("5");
    await edit.getByLabel("Name", { exact: true }).fill("GST");
    await edit.getByRole("button", { name: "Save changes" }).click();
    await expect(list.getByRole("listitem").filter({ hasText: "GST · 5%" })).toContainText("GST 5% · Added on top of prices");
  });
});

test.describe("Settings → Tax (India)", () => {
  test("no province presets; the branch takes a state code", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/settings/tax`);
    await expect(page.getByRole("heading", { name: "Tax rates" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Set up these rates" })).toHaveCount(0);
    await page.goto(`${WEB}/settings/branches`);
    const state = page.getByRole("textbox", { name: "State code" });
    await state.fill("ka");
    await page.getByRole("button", { name: "Save changes" }).click();
    await page.reload();
    await expect(state).toHaveValue("KA");
  });
});
