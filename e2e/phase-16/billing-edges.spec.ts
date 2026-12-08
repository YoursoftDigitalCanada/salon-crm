// QA, Phase 16 (Dev A's SaaS billing in the browser): edge cases on top of billing.spec.ts. The trial banner's
// countdown (1 day singular, urgent from 3 days, calm at 4, the trial over before the hourly job closes it); the
// read-only banner's Billing link from a deep page; the suspended lock page still signs out and still lets the owner
// pay (choose a plan through the fake checkout); a salon paying an older price is told so; a plan limit's message
// carries the plan's numbers. Direct SQL and Redis go to E2E_DB and E2E_REDIS_URL (a private run's own).
import { expect, type Page, test } from "@playwright/test";
import os from "node:os";
import path from "node:path";
import { API, type Owner, registerOwner, WEB } from "../support/session";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pg = require(require.resolve("pg", { paths: [path.resolve(__dirname, "../../apps/api")] })) as {
  Client: new (o: { connectionString: string }) => { connect(): Promise<void>; query(q: string, p: unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> };
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Redis } = require(require.resolve("ioredis", { paths: [path.resolve(__dirname, "../../apps/api")] })) as {
  Redis: new (url: string) => { keys(p: string): Promise<string[]>; del(k: string): Promise<number>; quit(): Promise<unknown> };
};

async function sql<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
  const u = new URL(process.env.PG_SUPER_URL ?? `postgresql://${os.userInfo().username}@localhost:5432/postgres`);
  u.pathname = `/${process.env.E2E_DB ?? "salon_crm_e2e"}`;
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    return (await c.query(query, params)).rows as T[];
  } finally {
    await c.end();
  }
}

/** Drop the API's 60 s membership cache, which carries the salon's status. */
async function dropCache(tenantId: string) {
  const url =
    process.env.E2E_REDIS_URL ??
    (() => {
      const u = new URL(process.env.REDIS_URL ?? "redis://localhost:6379");
      u.pathname = "/6";
      return u.toString();
    })();
  const r = new Redis(url);
  for (const k of await r.keys(`mc:${tenantId}:*`)) await r.del(k);
  await r.quit();
}

async function restrict(tenantId: string, status: "read_only" | "suspended", reason: string) {
  await sql("UPDATE tenants SET status = $2 WHERE id = $1", [tenantId, status]);
  await sql(
    `INSERT INTO tenant_billing (tenant_id, restricted_since, restricted_reason, suspended_since, updated_at)
     VALUES ($1, now(), $2, CASE WHEN $3 = 'suspended' THEN now() END, now())
     ON CONFLICT (tenant_id) DO UPDATE SET restricted_since = now(), restricted_reason = $2,
       suspended_since = CASE WHEN $3 = 'suspended' THEN now() END, updated_at = now()`,
    [tenantId, reason, status],
  );
  await dropCache(tenantId);
}

const auth = (o: Owner) => ({ authorization: `Bearer ${o.token}`, origin: WEB });
async function subscribe(page: Page, o: Owner, planCode: string) {
  const r = await page.request.post(`${API}/billing/checkout`, { headers: auth(o), data: { planCode, interval: "month" } });
  expect(r.status(), await r.text()).toBe(200);
  const { url } = (await r.json()) as { url: string };
  expect((await page.request.get(`${url}/pay`, { maxRedirects: 0 })).status()).toBe(303);
}
const code = (tag: string) => `qa16a_${tag}_${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test.describe("SaaS billing edges", () => {
  test("the trial banner: 1 day (singular, urgent), 3 days (urgent), 4 days (calm), and over before the job closes it", async ({ page }) => {
    const o = await registerOwner(page, { timezone: "America/Toronto" });
    const banner = page.getByTestId("billing-banner");
    const at = async (interval: string) => {
      await sql(`UPDATE tenants SET trial_ends_at = now() + interval '${interval}' WHERE id = $1`, [o.tenantId]);
      await dropCache(o.tenantId);
      await page.goto(`${WEB}/`);
    };
    await at("1 day - 1 minute");
    await expect(banner).toContainText("1 day left in your free trial.");
    await expect(banner).toHaveAttribute("role", "alert");
    await at("3 days - 1 minute");
    await expect(banner).toContainText("3 days left in your free trial.");
    await expect(banner).toHaveAttribute("role", "alert");
    await at("4 days - 1 minute");
    await expect(banner).toContainText("4 days left in your free trial.");
    await expect(banner).toHaveAttribute("role", "status");
    // The trial ended an hour ago but the hourly job hasn't run: the banner already says so.
    await at("-1 hour");
    await expect(banner).toHaveAttribute("data-kind", "trial_over");
    await expect(banner).toContainText("Your free trial has ended: the salon is read-only until you choose a plan.");
    await banner.getByRole("link", { name: "Choose a plan" }).click();
    await expect(page).toHaveURL(`${WEB}/settings/billing`);
  });

  test("read-only for an unpaid invoice: the banner's Billing link works from a deep page and the page says when it is suspended", async ({ page }) => {
    const o = await registerOwner(page, { timezone: "America/Toronto" });
    await restrict(o.tenantId, "read_only", "payment_failed");
    await page.goto(`${WEB}/clients`);
    const banner = page.getByTestId("billing-banner");
    await expect(banner).toHaveAttribute("data-kind", "read_only");
    await expect(banner).toContainText("The salon is read-only: you can see everything but change nothing");
    await banner.getByRole("link", { name: "Fix billing" }).click();
    await expect(page).toHaveURL(`${WEB}/settings/billing`);
    await expect(page.getByTestId("billing-status")).toHaveText("Read-only");
    const when = new Date(Date.now() + 14 * 86_400_000).toLocaleDateString("en-GB");
    await expect(page.getByText(`The payment is overdue. The account will be suspended on ${when} unless it is paid.`)).toBeVisible();
  });

  test("the suspended lock page: signing out works from it", async ({ page }) => {
    const o = await registerOwner(page, { timezone: "America/Toronto" });
    await restrict(o.tenantId, "suspended", "trial_ended");
    await page.goto(`${WEB}/clients`);
    await expect(page.getByTestId("billing-lock")).toBeVisible();
    await page.getByRole("button", { name: "Account menu" }).click();
    await page.getByRole("menuitem", { name: "Log out" }).or(page.getByRole("button", { name: "Log out" })).first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Log out" }).click();
    await expect(page).toHaveURL(/\/login/);
    // Signed out for real: the API no longer refreshes this browser's session.
    expect((await page.request.post(`${API}/auth/refresh`, { headers: { origin: WEB } })).status()).toBeGreaterThanOrEqual(400);
  });

  test("the suspended lock page: the owner opens billing, pays through the checkout, and every page opens again", async ({ page }) => {
    const o = await registerOwner(page, { timezone: "America/Toronto" });
    await restrict(o.tenantId, "suspended", "trial_ended");
    await page.goto(`${WEB}/clients`);
    await expect(page.getByTestId("billing-lock")).toBeVisible();
    await page.getByTestId("billing-lock").getByRole("link", { name: "Open billing" }).click();
    await expect(page.getByTestId("billing-status")).toHaveText("Suspended");
    await page.getByTestId("billing-choose").click();
    await page.getByTestId("plan-solo").getByRole("button", { name: "Choose Solo" }).click();
    await expect(page.getByText("Test subscription checkout (stripe, no real money)")).toBeVisible();
    await page.locator("#pay").click();
    await expect(page).toHaveURL(`${WEB}/settings/billing?checkout=success`);
    await expect(page.getByTestId("billing-status")).toHaveText("Active");
    await expect(page.getByTestId("billing-banner")).toHaveCount(0);
    await page.goto(`${WEB}/clients`);
    await expect(page.getByTestId("billing-lock")).toHaveCount(0);
  });

  test("suspended for an unpaid invoice (a real failed renewal): the billing page's 'Pay the open invoice' pays it through the portal and opens everything", async ({ page }) => {
    // Review item 3: checkout is refused while past due, so the page offers the provider's portal (the stand-in's here).
    const o = await registerOwner(page, { timezone: "America/Toronto" });
    await subscribe(page, o, "solo");
    const [sub] = await sql<{ provider_subscription_id: string }>("SELECT provider_subscription_id FROM subscriptions WHERE tenant_id = $1 AND status <> 'cancelled'", [o.tenantId]);
    const renew = await page.request.post(`${API}/dev/billing/subscriptions/${sub!.provider_subscription_id}/renew`, { data: { provider: "stripe", fail: true } });
    expect(renew.status(), await renew.text()).toBe(200);
    await restrict(o.tenantId, "suspended", "payment_failed");
    await page.goto(`${WEB}/settings/billing`);
    await expect(page.getByTestId("billing-status")).toHaveText("Suspended");
    await expect(page.getByText("The account is suspended for an unpaid invoice. Paying it opens everything again.")).toBeVisible();
    const pay = page.getByTestId("billing-pay");
    await expect(pay).toHaveText(/Pay the open invoice/);
    await pay.click();
    await expect(page.locator("#due")).toBeVisible();
    await page.locator("#pay").click();
    await page.waitForURL((u) => u.toString().startsWith(WEB));
    await expect.poll(async () => (await sql<{ status: string }>("SELECT status FROM tenants WHERE id = $1", [o.tenantId]))[0]!.status).toBe("active");
    await page.goto(`${WEB}/settings/billing`);
    await expect(page.getByTestId("billing-status")).toHaveText("Active");
    await page.goto(`${WEB}/clients`);
    await expect(page.getByTestId("billing-lock")).toHaveCount(0);
  });

  test("a salon paying an older price sees the grandfathered note and its own price; the picker shows today's", async ({ page }) => {
    const c = code("grand");
    await sql(
      `INSERT INTO plans (code, name, price_monthly, price_yearly, currency, limits, features, is_public, sort)
       VALUES ($1, 'QA Grandfathered', 50, 500, 'CAD', '{"staff": 5, "branches": 1}', '{"ai": false, "perLocation": false, "extra": {}, "packs": {}}', true, 99)`,
      [c],
    );
    try {
      const o = await registerOwner(page, { timezone: "America/Toronto" });
      await subscribe(page, o, c);
      // What BillingService.updatePlan does for a new monthly price: a new provider price, the old one in the history.
      const history = [{ provider: "stripe", interval: "month", priceId: `price_fake_${c}_month`, amount: "50.00", currency: "CAD", until: new Date().toISOString() }];
      await sql(`UPDATE plans SET price_monthly = 65, price_yearly = 650, provider_plan_ids = $2, price_history = $3 WHERE code = $1`, [
        c,
        JSON.stringify({ stripe: { month: `price_fake_${c}_month_new` } }),
        JSON.stringify(history),
      ]);
      await page.goto(`${WEB}/settings/billing`);
      await expect(page.getByTestId("billing-plan")).toHaveText("QA Grandfathered");
      await expect(page.getByText("You keep the price you signed up at until you change plan.")).toBeVisible();
      await expect(page.locator(".st-plan-price strong")).toHaveText("CA$50.00");
      await page.getByTestId("billing-choose").click();
      await expect(page.getByTestId(`plan-${c}`)).toContainText("CA$65.00");
    } finally {
      await sql("UPDATE plans SET is_public = false WHERE code = $1", [c]);
    }
  });

  test("a plan limit refuses with the plan's numbers (plural), and the meter shows it full", async ({ page }) => {
    const c = code("lim");
    await sql(`INSERT INTO plans (code, name, price_monthly, price_yearly, currency, limits, is_public) VALUES ($1, 'QA Two Staff', 10, 100, 'USD', '{"staff": 2}', false)`, [c]);
    const o = await registerOwner(page, { timezone: "America/Toronto" });
    await sql("UPDATE tenants SET plan_id = (SELECT id FROM plans WHERE code = $2) WHERE id = $1", [o.tenantId, c]);
    for (const name of ["First Stylist", "Second Stylist"]) expect((await page.request.post(`${API}/staff`, { headers: auth(o), data: { name } })).status()).toBe(201);
    await page.goto(`${WEB}/settings/staff`);
    await page.getByRole("button", { name: "Add staff" }).click();
    const form = page.getByRole("form", { name: "Add staff" });
    await form.getByLabel("Name").fill("Third Stylist");
    await form.getByRole("button", { name: "Add staff" }).click();
    await expect(form.getByText("Your plan includes 2 active staff members: upgrade it in Settings → Billing to add more")).toBeVisible();
    await page.goto(`${WEB}/settings/billing`);
    const meter = page.getByTestId("meter-staff");
    await expect(meter).toContainText("2 of 2");
    await expect(meter).toHaveClass(/over/);
  });
});
