// Phase 9 inventory import and export (PLAN.md §2H "import/export", review log #38): the owner imports a CSV from
// another system: the preview shows which column holds what, the first products, and the rows left out (a product
// already there, a bad number) by row; adding them puts them in the list with their stock. The export downloads an
// .xlsx of the shelf. A file without a name column is explained before anything is saved.
import { expect, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const CSV = [
  "Product name,Product code,EAN,Group,Qty,Cost,Retail price",
  "Argan oil,AO-1,4006381333931,Hair care,12,\"8,50\",24",
  "Shampoo,SH-1,,Hair care,6,4,12",
  "Comb,,,Tools,3,,3",
  "Spray,SP-1,,,lots,,9",
  ",X-1,,,,,",
].join("\n");

test("import a CSV: preview, rows left out, then the products are there; export downloads the shelf", async ({ page }) => {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
  expect((await page.request.post(`${API}/inventory/products`, { headers, data: { name: "Comb", sellPrice: "3" } })).ok()).toBe(true);

  await page.goto(`${WEB}/inventory`);
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Import products" })).toBeVisible();

  // A file without a name column: explained, nothing saved.
  await dialog.getByTestId("inventory-import-file").setInputFiles({ name: "bad.csv", mimeType: "text/csv", buffer: Buffer.from("SKU,Price\nA,1\n") });
  await expect(dialog.getByRole("alert")).toContainText('No column for the product name: name one "Name" and try again');

  await dialog.getByTestId("inventory-import-file").setInputFiles({ name: "stock.csv", mimeType: "text/csv", buffer: Buffer.from(CSV) });
  await expect(dialog.getByTestId("import-summary")).toContainText("5 rows in stock.csv: 2 new products · 2 skipped · 1 with a problem");
  const columns = dialog.getByRole("list", { name: "Columns found" });
  await expect(columns.getByRole("listitem").filter({ hasText: "Barcode" })).toContainText("EAN");
  await expect(columns.getByRole("listitem").filter({ hasText: "Brand" })).toContainText("Not in the file");
  await expect(dialog.getByRole("table", { name: "First products to add" }).getByRole("row", { name: /Argan oil/ })).toContainText("12 pcs");
  await expect(dialog.getByTestId("import-problem")).toHaveText(["Row 4 · Comb — Comb is there already", "Row 5 · Spray — Stock isn't a number: lots"]);

  await dialog.getByRole("button", { name: "Add 2 products" }).click();
  await expect(dialog.getByTestId("import-result")).toContainText(/2 products added; 2 with stock at .+/);
  await expect(dialog.getByTestId("import-result")).toContainText("1 new category · 2 skipped · 1 with a problem");
  await dialog.getByRole("button", { name: "Done" }).click();

  await expect(page.getByTestId("product-row")).toHaveCount(3);
  await expect(page.getByRole("row", { name: /Argan oil/ }).getByTestId("stock")).toHaveText("12 pcs");
  await expect(page.getByRole("row", { name: /Shampoo/ })).toContainText("Hair care");

  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click()]);
  expect(file.suggestedFilename()).toMatch(/^products-.+-\d{4}-\d{2}-\d{2}\.xlsx$/);
});
