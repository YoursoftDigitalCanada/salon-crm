// Phase 15 (Dev B) review fixes on screen: a refresh that fails keeps the figures shown with a small note (the error
// card is only for no data); the week calendar's error with Try again, and its arrows stop at ±104 weeks; lead
// sources past six fold into one "other"; the Calls and WhatsApp sections say they are salon-wide when a branch is
// picked; WhatsApp's three kinds of booking, messages not sent, and the approximate cost per message; the top bar's
// "Export data" opens Analytics and "Add new board" is gone.
import { expect, type Page, test } from "@playwright/test";
import { registerOwner, WEB } from "../support/session";
import { sql } from "./sql";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const main = (p: Page) => p.locator('main[data-view="dashboard"]');
/** The page thinks the window came back into view: TanStack Query refetches what is stale (older than 30 s). */
async function refocus(page: Page) {
  await page.clock.fastForward(31_000);
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
}
const failWith = (status: number) => ({ status, contentType: "application/json", body: JSON.stringify({ error: { code: "TEST", message: "Refused by the test" } }) });

test.describe("review fixes", () => {
  test("the dashboard keeps its figures when a refresh fails, and says so", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.clock.install();
    const owner = await registerOwner(page);
    const [{ id: branchId }] = await sql<{ id: string }>("SELECT id FROM branches WHERE tenant_id = $1 LIMIT 1", [owner.tenantId]);
    const [sale] = await sql<{ id: string }>("INSERT INTO sales (tenant_id, branch_id, status, subtotal, total, paid_total, closed_at) VALUES ($1, $2, 'paid', 250, 250, 250, now()) RETURNING id", [owner.tenantId, branchId]);
    await sql("INSERT INTO sale_items (tenant_id, sale_id, item_type, name, unit_price, total) VALUES ($1, $2, 'service', 'Cut', 250, 250)", [owner.tenantId, sale.id]);
    await page.goto(`${WEB}/`);
    await expect(main(page).locator('[data-kpi="revenue"] .kpi-val')).toHaveAttribute("data-value", "250");
    await expect(page.getByTestId("stale-note")).toHaveCount(0);

    let fail = true;
    await page.route(/\/api\/v1\/reports\/dashboard(\?|$)/, (r) => (fail ? r.fulfill(failWith(400)) : r.fallback()));
    await refocus(page);
    await expect(page.getByTestId("stale-note")).toHaveText(/Couldn’t refresh, showing earlier data/);
    // The cards stay; no error card.
    await expect(main(page).locator('[data-kpi="revenue"] .kpi-val')).toHaveAttribute("data-value", "250");
    await expect(main(page).getByText("Couldn’t load the dashboard")).toHaveCount(0);

    fail = false;
    await page.getByTestId("stale-note").getByRole("button", { name: "Try again" }).click();
    await expect(page.getByTestId("stale-note")).toHaveCount(0);
    await expect(main(page).locator('[data-kpi="revenue"] .kpi-val')).toHaveAttribute("data-value", "250");
    expect(errors).toEqual([]);
  });

  test("the week calendar: an error with Try again, its own route for other weeks, and arrows that stop at 104 weeks", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/`);
    const card = main(page).locator(".cal-card");
    await expect(card.locator(".wd")).toHaveCount(7);

    let fail = true;
    const asked: string[] = [];
    await page.route(/\/api\/v1\/reports\/dashboard\/week/, (r) => {
      asked.push(new URL(r.request().url()).search);
      return fail ? r.fulfill(failWith(400)) : r.fallback();
    });
    await card.getByRole("button", { name: "Next week" }).click();
    await expect(card.getByTestId("week-error")).toContainText("Couldn’t load this week.");
    expect(asked).toEqual(["?week=1"]);
    fail = false;
    await card.getByTestId("week-error").getByRole("button", { name: "Try again" }).click();
    await expect(card.locator(".wd")).toHaveCount(7);
    await expect(card.getByTestId("week-error")).toHaveCount(0);

    // Back to this week, then forward to the limit: the next arrow is off at +104 and the page asks for no more.
    await card.getByRole("button", { name: "Today" }).click();
    const next = card.getByRole("button", { name: "Next week" });
    for (let i = 0; i < 104; i++) await next.click();
    await expect(next).toBeDisabled();
    await expect(card.getByRole("button", { name: "Previous week" })).toBeEnabled();
    await next.click({ force: true });
    await expect.poll(() => asked.filter((q) => q === "?week=105").length).toBe(0);
    expect(asked.at(-1)).toBe("?week=104");
  });

  test("lead sources past six: one \"other\" with the leads that had no source", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const owner = await registerOwner(page);
    const add = (source: string | null, n: number) => sql("INSERT INTO leads (tenant_id, name, source) SELECT $1, 'Lead', $2 FROM generate_series(1, $3)", [owner.tenantId, source, n]);
    await add("instagram", 6);
    await add(null, 5);
    await add("walk_in", 4);
    await add("website", 3);
    await add("referral", 2);
    await add("facebook", 2);
    await add("google", 1);
    await page.goto(`${WEB}/`);
    const legend = main(page).locator(".src-legend li");
    await expect(legend).toHaveCount(6);
    await expect(legend.filter({ hasText: "Other" })).toHaveCount(1);
    expect(errors).toEqual([]);
  });

  test("Calls and WhatsApp: a refresh that fails keeps the figures; salon-wide with a branch picked; WhatsApp's parts", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.clock.install();
    const owner = await registerOwner(page);
    const t = owner.tenantId;
    await sql("INSERT INTO branches (tenant_id, name, timezone) SELECT $1, 'Second branch', timezone FROM tenants WHERE id = $1", [t]);
    await sql(
      "INSERT INTO notification_log (tenant_id, event, channel, recipient, status, dedupe_key, provider_id, created_at, sent_at) VALUES ($1, 'reminder_24h', 'whatsapp', '+919800000001', 'delivered', $2, 'wamid.r1', now(), now())",
      [t, `e2e15r:${t}:1`],
    );
    await sql("INSERT INTO notification_log (tenant_id, event, channel, recipient, status, dedupe_key, created_at) VALUES ($1, 'reminder_24h', 'whatsapp', '+919800000001', 'failed', $2, now())", [t, `e2e15r:${t}:2`]);
    const [{ id: branchId }] = await sql<{ id: string }>("SELECT id FROM branches WHERE tenant_id = $1 AND name <> 'Second branch' LIMIT 1", [t]);
    const [{ id: user }] = await sql<{ id: string }>("SELECT id FROM users WHERE email = $1", [owner.email]);
    for (const by of [null, user])
      await sql("INSERT INTO appointments (tenant_id, branch_id, ref_code, status, source, starts_at, ends_at, created_by) VALUES ($1, $2, $3, 'confirmed', 'whatsapp', now() + interval '1 day', now() + interval '1 day 30 minutes', $4)", [
        t,
        branchId,
        `E2ER${Date.now() % 100000}${by ? "B" : "A"}`,
        by,
      ]);

    await page.goto(`${WEB}/analytics/whatsapp`);
    const wa = page.getByTestId("whatsapp-section");
    await expect(wa.locator('[data-kpi="sent"]')).toHaveAttribute("data-value", "1");
    await expect(wa).toContainText("0 failed · 1 not sent");
    await expect(wa.locator('[data-booking="ai"]')).toHaveText("0");
    await expect(wa.locator('[data-booking="flow"]')).toHaveText("1");
    await expect(wa.locator('[data-booking="other"]')).toHaveText("1");
    await expect(wa).toContainText("Booked in the WhatsApp booking form");
    await expect(wa).toContainText("Other (added by the team)");
    await expect(wa.getByTestId("whatsapp-salon-wide")).toHaveCount(0);

    // A branch picked: the section says it counts the whole salon.
    await page.getByRole("button", { name: "Branch", exact: true }).click();
    await page.locator(".select-pop").getByText("Second branch").click();
    await expect(wa.getByTestId("whatsapp-salon-wide")).toHaveText("WhatsApp is counted for the whole salon, not per branch.");
    await page.getByRole("tablist", { name: "Report sections" }).getByRole("tab", { name: "Calls", exact: true }).click();
    const calls = page.getByTestId("calls-section");
    await expect(calls.getByTestId("calls-salon-wide")).toHaveText("Calls are counted for the whole salon, not per branch.");
    await expect(calls.locator(".an-sec-legend")).toContainText("Picked up (calls made)");

    // A refresh that fails keeps the figures, with a note.
    let fail = true;
    await page.route(/\/api\/v1\/reports\/calls\?/, (r) => (fail ? r.fulfill(failWith(400)) : r.fallback()));
    await refocus(page);
    await expect(calls.getByTestId("stale-note")).toHaveText(/Couldn’t refresh, showing earlier data/);
    await expect(calls.locator('[data-kpi="calls"]')).toHaveAttribute("data-value", "0");
    await expect(calls.getByText("Couldn’t load the calls report")).toHaveCount(0);
    fail = false;
    await calls.getByTestId("stale-note").getByRole("button", { name: "Try again" }).click();
    await expect(calls.getByTestId("stale-note")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("the top bar: Export data opens Analytics; no Add new board", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/`);
    await expect(main(page)).toBeVisible();
    await expect(page.getByRole("button", { name: "Add new board" })).toHaveCount(0);
    await page.locator(".topbar").getByRole("button", { name: "Export data" }).click();
    await expect(page.locator('main[data-view="analytics"]')).toBeVisible();
    await expect(page).toHaveURL(/\/analytics/);
  });
});
