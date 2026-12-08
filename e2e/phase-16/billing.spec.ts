// Phase 16 (Dev A): the salon's SaaS billing in the browser. A new salon shows its trial banner (urgent in the last
// days); the owner upgrades through the fake checkout (BILLING_MODE fake: a local test page, no provider is called) and
// comes back to an active plan; a plan's staff limit refuses the next person with the plan's message; a read-only salon
// reads but can't write, and a suspended one opens only Settings → Billing. Direct SQL and Redis go to E2E_DB and
// E2E_REDIS_URL (a private run's own), as e2e/phase-15/reports-edges.spec.ts does.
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

/** Drop the API's 60 s membership cache, which carries the salon's status (as the API tests do). */
async function dropCache(tenantId: string) {
  // The suite's API uses Redis DB 6 (playwright.config.ts redisDb(6)); a private run passes its own in E2E_REDIS_URL.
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

/** What the worker's dunning job does at the end of a trial (apps/worker/src/billing/dunning.ts), done by hand. */
async function setStatus(tenantId: string, status: "read_only" | "suspended", reason: string) {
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

/** Subscribe through the API and the fake checkout page's Pay link (the browser flow is the upgrade test's). */
async function subscribe(page: Page, o: Owner, planCode: string) {
  const r = await page.request.post(`${API}/billing/checkout`, { headers: auth(o), data: { planCode, interval: "month" } });
  expect(r.status(), await r.text()).toBe(200);
  const { url } = (await r.json()) as { url: string };
  const paid = await page.request.get(`${url}/pay`, { maxRedirects: 0 });
  expect(paid.status()).toBe(303);
}

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test.describe("SaaS billing", () => {
  test("a new salon's trial banner counts down, urgent in the last 3 days", async ({ page }) => {
    const o = await registerOwner(page, { timezone: "America/Toronto" });
    await page.goto(`${WEB}/`);
    const banner = page.getByTestId("billing-banner");
    await expect(banner).toHaveAttribute("data-kind", "trial");
    await expect(banner).toContainText("14 days left in your free trial.");
    await expect(banner).toHaveAttribute("role", "status");
    await expect(banner.getByRole("link", { name: "Choose a plan" })).toBeVisible();

    await sql("UPDATE tenants SET trial_ends_at = now() + interval '2 days' - interval '1 minute' WHERE id = $1", [o.tenantId]);
    await page.reload();
    await expect(banner).toContainText("2 days left in your free trial.");
    await expect(banner).toHaveAttribute("role", "alert");
    await banner.getByRole("link", { name: "Choose a plan" }).click();
    await expect(page).toHaveURL(`${WEB}/settings/billing`);
    await expect(page.getByTestId("billing-status")).toHaveText("Free trial");
    await expect(page.getByTestId("billing-plan")).toHaveText("Free trial of Pro / AI");
  });

  test("the owner upgrades through the fake checkout and comes back to an active plan", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await registerOwner(page, { timezone: "America/Toronto" });
    await page.goto(`${WEB}/settings/billing`);
    await expect(page.getByTestId("billing-status")).toHaveText("Free trial");
    await page.getByTestId("billing-choose").click();
    const team = page.getByTestId("plan-team");
    await expect(team).toContainText("CA$79.00");
    await expect(team).toContainText("Up to 3 staff");
    await team.getByRole("button", { name: "Choose Team" }).click();

    // The fake provider's checkout page (on the API); nothing leaves this machine.
    await expect(page.getByText("Test subscription checkout (stripe, no real money)")).toBeVisible();
    await page.locator("#pay").click();

    await expect(page).toHaveURL(`${WEB}/settings/billing?checkout=success`);
    await expect(page.getByText("Thank you! Your subscription is starting")).toBeVisible();
    await expect(page.getByTestId("billing-status")).toHaveText("Active");
    await expect(page.getByTestId("billing-plan")).toHaveText("Team");
    await expect(page.getByTestId("billing-banner")).toHaveCount(0);
    await expect(page.getByTestId("meter-staff")).toContainText("of 3");
    expect(errors).toEqual([]);
  });

  test("the plan's staff limit refuses the next person with the plan's message", async ({ page }) => {
    const o = await registerOwner(page, { timezone: "America/Toronto" });
    await subscribe(page, o, "solo");
    // Solo includes one active staff member: fill it.
    const s = (await (await page.request.get(`${API}/billing/subscription`, { headers: auth(o) })).json()) as { usage: { metric: string; used: number }[] };
    if (s.usage.find((u) => u.metric === "staff")!.used < 1) {
      expect((await page.request.post(`${API}/staff`, { headers: auth(o), data: { name: "First Stylist" } })).status()).toBe(201);
    }

    await page.goto(`${WEB}/settings/staff`);
    await page.getByRole("button", { name: "Add staff" }).click();
    const form = page.getByRole("form", { name: "Add staff" });
    await form.getByLabel("Name").fill("One Too Many");
    await form.getByRole("button", { name: "Add staff" }).click();
    await expect(form.getByText("Your plan includes 1 active staff member: upgrade it in Settings → Billing to add more")).toBeVisible();

    await page.goto(`${WEB}/settings/billing`);
    await expect(page.getByTestId("billing-plan")).toHaveText("Solo");
    await expect(page.getByTestId("meter-staff")).toContainText("1 of 1");
  });

  test("a read-only salon reads but can't write; a suspended one opens only billing", async ({ page }) => {
    const o = await registerOwner(page, { timezone: "America/Toronto" });
    await setStatus(o.tenantId, "read_only", "trial_ended");

    await page.goto(`${WEB}/settings/staff`);
    const banner = page.getByTestId("billing-banner");
    await expect(banner).toHaveAttribute("data-kind", "read_only");
    await expect(banner).toContainText("The salon is read-only");
    // Reads work: the staff list loads.
    await expect(page.getByText("No staff yet. Add the people clients can book.")).toBeVisible();
    // Writes don't.
    await page.getByRole("button", { name: "Add staff" }).click();
    const form = page.getByRole("form", { name: "Add staff" });
    await form.getByLabel("Name").fill("Not Saved");
    await form.getByRole("button", { name: "Add staff" }).click();
    await expect(form.getByText("This salon is read-only until billing is fixed")).toBeVisible();
    await page.getByRole("dialog", { name: "Add staff" }).getByRole("button", { name: "Cancel" }).click();
    // Billing still opens, and says why.
    await banner.getByRole("link", { name: "Fix billing" }).click();
    await expect(page.getByTestId("billing-status")).toHaveText("Read-only");
    await expect(page.getByText("The free trial has ended. Choose a plan to start again.")).toBeVisible();

    await setStatus(o.tenantId, "suspended", "trial_ended");
    await page.goto(`${WEB}/clients`);
    await expect(page.getByTestId("billing-lock")).toBeVisible();
    await expect(page.getByTestId("billing-banner")).toHaveAttribute("data-kind", "suspended");
    await page.getByTestId("billing-lock").getByRole("link", { name: "Open billing" }).click();
    await expect(page.getByTestId("billing-status")).toHaveText("Suspended");
    await expect(page.getByTestId("billing-lock")).toHaveCount(0);
  });
});
