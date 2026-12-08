// Phase 15 Analytics page (PLAN.md §2K reports; the theme's Analytics page on GET /reports/*): a salon's sale shows in
// the headline numbers and the revenue card exactly as GET /reports/revenue counts it, the Sales tab lists the service,
// a report downloads as CSV and Excel under the API's file name, a failing report shows its error with Try again (and
// recovers), and a new salon's page shows its empty states without errors. Phase 15 review: a gift card sold is money
// taken, not revenue; the targets form lists only active stylists and sends only what changed; against a target the
// chart draws the targeted stylists' before-tax revenue, the salon's beside it.
import { expect, type Page, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function salonWithSale(page: Page) {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
  const post = async (url: string, data: unknown) => {
    const r = await page.request.post(`${API}${url}`, { headers, data });
    expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  const cut = await post("/services", { name: "Signature cut", durationMin: 30, price: "50" });
  const asha = await post("/staff", { name: "Asha" });
  const sale = await post("/sales", {
    items: [{ type: "service", refId: cut.id, staffId: asha.id }],
    payments: [{ method: "cash", amount: "50" }],
  });
  return { ...o, headers, sale: sale as { id: string; total: string; status: string } };
}

test("the sale shows in the headline numbers and the revenue card, as the API counts it", async ({
  page,
}) => {
  const s = await salonWithSale(page);
  expect(s.sale.status).toBe("paid");
  const report = await (
    await page.request.get(`${API}/reports/revenue`, { headers: s.headers })
  ).json();
  expect(report.totals.revenue).toBe(s.sale.total);
  expect(report.totals.sales).toBe(1);

  await page.goto(`${WEB}/analytics`);
  await expect(page.getByRole("heading", { name: "Reports" })).toBeVisible();
  await expect(page.getByTestId("kpi-rev")).toContainText(s.sale.total, { timeout: 15_000 });
  await expect(page.getByTestId("kpi-sales")).toContainText("1");
  await expect(page.getByTestId("revenue-net")).toContainText(s.sale.total);
  // The team leaderboard has the stylist.
  await expect(page.getByTestId("staff-row").filter({ hasText: "Asha" })).toBeVisible();

  // Sales tab: the service, with what it brought in.
  await page
    .getByRole("tablist", { name: "Report sections" })
    .getByRole("tab", { name: "Sales", exact: true })
    .click();
  await expect(page).toHaveURL(`${WEB}/analytics/sales`);
  await expect(page.getByTestId("sales-net")).toContainText(s.sale.total);
  await expect(page.getByTestId("service-row").filter({ hasText: "Signature cut" })).toContainText(
    s.sale.total,
  );
});

test("a report downloads as CSV and Excel under the API's file name", async ({ page }) => {
  const s = await salonWithSale(page);
  await page.goto(`${WEB}/analytics`);
  await expect(page.getByTestId("revenue-net")).toContainText(s.sale.total, { timeout: 15_000 });

  await page.getByRole("button", { name: "Export Revenue vs target" }).click();
  const [csv] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: "CSV" }).click(),
  ]);
  expect(csv.suggestedFilename()).toMatch(/^revenue-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv$/);
  const text = readFileSync((await csv.path())!, "utf8");
  expect(text).toContain("Revenue (excl. credit)");
  expect(text).toContain(s.sale.total);
  await expect(page.getByText("Report downloaded")).toBeVisible();

  await page
    .getByRole("tablist", { name: "Report sections" })
    .getByRole("tab", { name: "Sales", exact: true })
    .click();
  await page.getByRole("button", { name: "Export Services" }).click();
  const [xlsx] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: "Excel (.xlsx)" }).click(),
  ]);
  expect(xlsx.suggestedFilename()).toMatch(/^services-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.xlsx$/);
  const bytes = readFileSync((await xlsx.path())!);
  expect(bytes.subarray(0, 2).toString()).toBe("PK"); // an .xlsx is a zip
});

test("a failing report shows its error with Try again, and recovers", async ({ page }) => {
  const s = await salonWithSale(page);
  let fail = true;
  await page.route(/\/api\/v1\/reports\/revenue\?/, (r) =>
    fail
      ? r.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "INTERNAL", message: "QA outage" } }),
        })
      : r.continue(),
  );
  await page.goto(`${WEB}/analytics`);
  const err = page.getByTestId("report-error").first();
  await expect(err).toContainText("This report couldn't be loaded", { timeout: 15_000 });
  // The other cards still load (one report failing doesn't take the page down).
  await expect(page.getByTestId("staff-row").filter({ hasText: "Asha" })).toBeVisible();
  fail = false;
  await err.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("revenue-net")).toContainText(s.sale.total);
  await expect(page.getByTestId("report-error")).toHaveCount(0);
});

test("a new salon's reports show their empty states, without errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}`);
  });
  await registerOwner(page);
  await page.goto(`${WEB}/analytics`);
  await expect(page.getByText("No sales in these days").first()).toBeVisible({ timeout: 15_000 });
  const tabs = page.getByRole("tablist", { name: "Report sections" });
  for (const name of ["Sales", "Team", "Clients", "Marketing", "Register"]) {
    await tabs.getByRole("tab", { name, exact: true }).click();
    await expect(page.locator(".analytics .card").first()).toBeVisible();
    await expect(page.getByText("Loading…")).toHaveCount(0, { timeout: 15_000 });
  }
  const text = await page.locator("body").innerText();
  expect(text).not.toMatch(/\bNaN\b|Infinity|undefined/);
  expect(errors).toEqual([]);
});

test("a gift card sold is money taken, not revenue; targets go to active stylists only", async ({
  page,
}) => {
  const s = await salonWithSale(page);
  const post = async (url: string, data: unknown, method: "post" | "put" = "post") => {
    const r = await page.request[method](`${API}${url}`, { headers: s.headers, data });
    expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  await post("/sales", {
    items: [{ type: "gift_card", amount: "25" }],
    payments: [{ method: "cash", amount: "25" }],
  });
  const gone = await post("/staff", { name: "Gone Stylist" });
  const del = await page.request.delete(`${API}/staff/${gone.id}`, { headers: s.headers });
  expect(del.ok(), await del.text()).toBe(true);

  await page.goto(`${WEB}/analytics`);
  await expect(page.getByTestId("revenue-net")).toContainText(s.sale.total, { timeout: 15_000 });
  await expect(page.getByTestId("revenue-taken")).toContainText("75.00");
  await expect(page.getByText("Payments", { exact: true })).toBeVisible();

  const tabs = page.getByRole("tablist", { name: "Report sections" });
  await tabs.getByRole("tab", { name: "Sales", exact: true }).click();
  await expect(page.getByTestId("sales-net")).toContainText(s.sale.total);
  await expect(page.getByTestId("sales-taken")).toContainText("75.00");
  await expect(page.getByText("Not revenue").first()).toBeVisible();

  await tabs.getByRole("tab", { name: "Team", exact: true }).click();
  await page.getByRole("button", { name: "Set targets" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Asha")).toBeVisible();
  await expect(dialog.getByText("Gone Stylist")).toHaveCount(0);
  const box = dialog.getByRole("textbox").first();
  await box.fill("1234567890");
  await expect(dialog.getByRole("button", { name: "Save targets" })).toBeDisabled();
  await box.fill("3000");
  const [put] = await Promise.all([
    page.waitForRequest((r) => r.url().endsWith("/reports/staff/targets") && r.method() === "PUT"),
    dialog.getByRole("button", { name: "Save targets" }).click(),
  ]);
  expect(put.postDataJSON().targets).toEqual([
    { staffId: expect.any(String), monthlyTarget: "3000" },
  ]);
  await expect(page.getByText("Targets saved")).toBeVisible();

  // With a target the Overview chart draws the targeted stylists' before-tax revenue against it (the "Target hit"
  // scope), and the whole salon's revenue before tax as its own line.
  await tabs.getByRole("tab", { name: "Overview", exact: true }).click();
  const legend = page.locator(".an-rev .legend");
  await expect(legend.getByText("Stylists with a target, before tax")).toBeVisible({ timeout: 15_000 });
  await expect(legend.getByTestId("legend-salon")).toContainText("Revenue before tax");
  await expect(page.getByTestId("target-note")).toContainText("1 stylist with a target");
  await legend.getByRole("button", { name: "Target" }).click();
  await expect(legend.getByTestId("legend-salon")).toHaveCount(0);
});
