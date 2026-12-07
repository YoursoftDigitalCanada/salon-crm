// Phase 9 stock counts (PLAN.md §2H "stock-take", review log #36): the owner starts a count, types what's on the shelf
// (a wrong number is caught on its line, search finds a product), saves, completes it after confirming; the shelf
// that was short is put right and its history says so, the one not counted is left alone. Another count is cancelled
// and changes nothing.
import { expect, type Page, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function salon(page: Page) {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
  const call = async <T = { id: string }>(url: string, data?: unknown, method = "post"): Promise<T> => {
    const r = await page.request.fetch(`${API}${url}`, { method, headers, data });
    expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
    return (await r.json()) as T;
  };
  return { ...o, call };
}

test.describe("Stock counts", () => {
  test("count the shelf, save, complete: what was short is put right, what wasn't counted stays", async ({ page }) => {
    const s = await salon(page);
    const oil = await s.call("/inventory/products", { name: "Argan oil", sku: "AO-1", costPrice: "8", sellPrice: "20", openingStock: "10" });
    await s.call("/inventory/products", { name: "Shampoo", costPrice: "4", sellPrice: "12", openingStock: "6" });
    const spray = await s.call("/inventory/products", { name: "Spray", sellPrice: "9", openingStock: "3" });

    await page.goto(`${WEB}/inventory`);
    await page.getByRole("tab", { name: "Stock counts" }).click();
    await expect(page).toHaveURL(/\/inventory\/counts$/);
    await expect(page.getByText("No stock counts yet")).toBeVisible();
    await page.getByRole("button", { name: "Start a count" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Start counting" }).click();

    await expect(page.getByRole("heading", { name: /^Stock count · /, level: 1 })).toBeVisible();
    await expect(page.getByTestId("count-line")).toHaveCount(3);
    await expect(page.getByTestId("count-summary")).toContainText("0 of 3 counted");
    await expect(page.getByRole("row", { name: "Argan oil" })).toContainText("10 pcs");

    // A wrong number is caught on its own line before anything is sent.
    await page.getByLabel("Count of Argan oil").fill("7");
    await page.getByLabel("Count of Shampoo").fill("six");
    await page.getByRole("button", { name: "Save counts" }).click();
    await expect(page.getByRole("row", { name: "Shampoo" }).getByText("A number, up to 4 decimals")).toBeVisible();
    await page.getByLabel("Count of Shampoo").fill("6");
    await page.getByRole("button", { name: "Save counts" }).click();
    await expect(page.getByTestId("count-summary")).toContainText("2 of 3 counted · 1 differ");
    await expect(page.getByRole("row", { name: "Argan oil" }).getByTestId("difference")).toHaveText("-3");
    await expect(page.getByRole("row", { name: "Argan oil" })).toContainText("-CA$24.00");
    await expect(page.getByRole("row", { name: "Shampoo" }).getByTestId("difference")).toHaveText("0");

    // Search by SKU finds one product; the saved count is still there after a reload.
    await page.getByPlaceholder("Search name, brand, SKU or barcode").fill("ao-1");
    await expect(page.getByTestId("count-line")).toHaveCount(1);
    await page.reload();
    await expect(page.getByLabel("Count of Argan oil")).toHaveValue("7");

    // Completing asks first, then puts stock right.
    await page.getByRole("button", { name: "Complete count" }).click();
    const confirm = page.getByRole("dialog");
    await expect(confirm).toContainText("2 products counted, 1 differ from the books.");
    await confirm.getByRole("button", { name: "Complete count" }).click();
    await expect(page.getByText("Count completed: stock put right")).toBeVisible();
    await expect(page.getByText("Completed", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Count of Argan oil")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Complete count" })).toHaveCount(0);

    await page.goto(`${WEB}/inventory/${oil.id}`);
    await expect(page.getByTestId("branch-stock")).toContainText("7 pcs");
    await expect(page.getByTestId("movement").first()).toContainText("Stock count");
    await expect(page.getByTestId("movement").first()).toContainText("Counted 7, the books said 10");
    const sp = await s.call<{ stockAllBranches: string }>(`/inventory/products/${spray.id}`, undefined, "get");
    expect(sp.stockAllBranches).toBe("3");

    // Another count, cancelled: nothing changes.
    await page.goto(`${WEB}/inventory/counts`);
    await expect(page.getByTestId("count-row")).toContainText("Completed");
    await page.getByRole("button", { name: "Start a count" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Start counting" }).click();
    await page.getByLabel("Count of Argan oil").fill("1");
    await page.getByRole("button", { name: "Cancel count" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel count" }).click();
    await expect(page.getByText("Count cancelled")).toBeVisible();
    await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
    const o = await s.call<{ stockAllBranches: string }>(`/inventory/products/${oil.id}`, undefined, "get");
    expect(o.stockAllBranches).toBe("7");
  });
});
