// QA edge cases for the Phase 15 Analytics page (Dev A): the page's numbers equal GET /reports/* for a hand-made
// salon; the range presets and the branch picker change them; a switched-off module hides its tab and cards without a
// single 403; a stylist with reports.own only gets the commission view; HTML in names is shown as text; a 500 shows an
// error card that recovers with Try again. Direct SQL goes to E2E_DB (a private run's database) like Dev B's sql.ts,
// because e2e/support/db.ts always writes to salon_crm_e2e.
import { type Browser, expect, type Page, type Response, test } from "@playwright/test";
import os from "node:os";
import path from "node:path";
import { API, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";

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

/** Switch a module off behind the app's back and drop the API's membership cache (as the API tests do). */
async function moduleOff(tenantId: string, mod: string) {
  await sql("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, $2) WHERE id = $1", [tenantId, mod]);
  // The suite's API uses Redis DB 6 (playwright.config.ts redisDb(6)); a private run passes its own in E2E_REDIS_URL.
  const url = process.env.E2E_REDIS_URL ?? (() => {
    const u = new URL(process.env.REDIS_URL ?? "redis://localhost:6379");
    u.pathname = "/6";
    return u.toString();
  })();
  const r = new Redis(url);
  for (const k of await r.keys(`mc:${tenantId}:*`)) await r.del(k);
  await r.quit();
}

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const tabs = (page: Page) => page.getByRole("tablist", { name: "Report sections" });
/** "1,234.50" as the page writes an amount (the currency symbol aside). */
const amt = (v: string | number) => new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(v));

async function salon(page: Page) {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
  const send = async (method: "post" | "patch" | "put", url: string, data: unknown) => {
    const r = await page.request[method](`${API}${url}`, { headers, data });
    expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  const get = async (url: string) => {
    const r = await page.request.get(`${API}${url}`, { headers });
    expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  await send("post", "/tax-rates/presets", { province: "ON" });
  const cut = await send("post", "/services", { name: "Signature cut", durationMin: 30, price: "50" });
  const colour = await send("post", "/services", { name: "Colour", durationMin: 60, price: "120.50" });
  const asha = await send("post", "/staff", { name: "Asha" });
  const bela = await send("post", "/staff", { name: "Bela" });
  return { ...o, headers, send, get, cut, colour, asha, bela };
}

/** Record every API answer of 400 or more while the page is used. */
function watch(page: Page) {
  const bad: string[] = [];
  page.on("response", (r: Response) => {
    if (r.url().startsWith(API) && r.status() >= 400) bad.push(`${r.status()} ${r.request().method()} ${r.url().replace(API, "")}`);
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}`);
  });
  return { bad, errors };
}

test("the page's numbers equal the API's for a hand-made salon (tips, a refund, two stylists, products)", async ({ page }) => {
  const s = await salon(page);
  const a = await s.send("post", "/sales", { items: [{ type: "service", refId: s.cut.id, staffId: s.asha.id }], tip: "7.25", payments: [{ method: "cash", amount: "63.75" }] });
  expect(a.status).toBe("paid");
  const b = await s.send("post", "/sales", {
    items: [
      { type: "service", refId: s.colour.id, staffId: s.bela.id },
      { type: "service", refId: s.cut.id, staffId: s.bela.id },
    ],
    payments: [{ method: "card", amount: "192.67" }],
  });
  await s.send("post", `/sales/${b.id}/refund`, { reason: "QA", items: [{ itemId: b.items[1].id, qty: 1 }] });
  const rev = await s.get("/reports/revenue");
  const sv = await s.get("/reports/services");

  await page.goto(`${WEB}/analytics`);
  const net = rev.totals.net ?? rev.totals.revenue;
  await expect(page.getByTestId("kpi-rev")).toContainText(amt(net), { timeout: 15_000 });
  await expect(page.getByTestId("kpi-sales")).toContainText(String(rev.totals.sales));
  await expect(page.getByTestId("revenue-net")).toContainText(amt(net));
  await expect(page.getByTestId("staff-row")).toHaveCount(2);

  await tabs(page).getByRole("tab", { name: "Sales", exact: true }).click();
  await expect(page.getByTestId("sales-net")).toContainText(amt(net));
  for (const row of sv.data as { name: string; net: string }[]) await expect(page.getByTestId("service-row").filter({ hasText: row.name })).toContainText(amt(row.net));
  if (rev.totals.tips !== undefined) await expect(page.locator(".an-rev-sum").first()).toContainText(amt(rev.totals.tips));
});

test("the range presets and the branch picker change the numbers (and the requests)", async ({ page }) => {
  const s = await salon(page);
  const uptown = await s.send("post", "/branches", { name: "Uptown", timezone: "America/Toronto" });
  // Today: 56.50 at the main branch, 136.17 at Uptown; 20 days ago: 56.50 more at the main branch.
  await s.send("post", "/sales", { items: [{ type: "service", refId: s.cut.id, staffId: s.asha.id }], payments: [{ method: "cash", amount: "56.50" }] });
  await s.send("post", "/sales", { branchId: uptown.id, items: [{ type: "service", refId: s.colour.id, staffId: s.bela.id }], payments: [{ method: "card", amount: "136.17" }] });
  const old = await s.send("post", "/sales", { items: [{ type: "service", refId: s.cut.id, staffId: s.asha.id }], payments: [{ method: "cash", amount: "56.50" }] });
  const ago = new Date(Date.now() - 20 * 86_400_000).toISOString();
  await sql("UPDATE sales SET closed_at = $2, created_at = $2 WHERE id = $1", [old.id, ago]);
  await sql("UPDATE payments SET created_at = $2 WHERE sale_id = $1", [old.id, ago]);

  await page.goto(`${WEB}/analytics`);
  const presets = page.getByRole("tablist", { name: "Date range" });
  // 30 days (the default): everything.
  await expect(page.getByTestId("revenue-net")).toContainText(amt(56.5 + 136.17 + 56.5), { timeout: 15_000 });
  const asked = page.waitForRequest((r) => r.url().includes("/reports/revenue?") && /from=/.test(r.url()) && !r.url().includes("branchId"));
  await presets.getByRole("tab", { name: "7D" }).click();
  const req = new URL((await asked).url());
  const days = (Date.parse(req.searchParams.get("to")!) - Date.parse(req.searchParams.get("from")!)) / 86_400_000 + 1;
  expect(days).toBe(7);
  await expect(page.getByTestId("revenue-net")).toContainText(amt(56.5 + 136.17));
  // The branch picker: Uptown only.
  const branchReq = page.waitForRequest((r) => r.url().includes("/reports/revenue?") && r.url().includes(`branchId=${uptown.id}`));
  await page.getByRole("button", { name: "Branch" }).click();
  await page.getByRole("menuitem", { name: "Uptown" }).click();
  await branchReq;
  await expect(page.getByTestId("revenue-net")).toContainText(amt(136.17));
  // Back to every branch, and 90 days.
  await page.getByRole("button", { name: "Branch" }).click();
  await page.getByRole("menuitem", { name: "All branches" }).click();
  await presets.getByRole("tab", { name: "90D" }).click();
  await expect(page.getByTestId("revenue-net")).toContainText(amt(56.5 + 136.17 + 56.5));
});

test("modules switched off: their tabs and cards are gone and the page never gets a 403", async ({ page }) => {
  const s = await salon(page);
  await s.send("post", "/sales", { items: [{ type: "service", refId: s.cut.id, staffId: s.asha.id }], payments: [{ method: "cash", amount: "56.50" }] });
  for (const m of ["pos", "bookings", "crm", "notifications"]) await moduleOff(s.tenantId, m);
  const w = watch(page);
  await page.goto(`${WEB}/analytics`);
  await expect(page.getByRole("heading", { name: "Reports" })).toBeVisible({ timeout: 15_000 });
  const t = tabs(page);
  for (const gone of ["Sales", "Team", "Register"]) await expect(t.getByRole("tab", { name: gone, exact: true })).toHaveCount(0);
  await expect(page.getByTestId("kpi-rev")).toHaveCount(0);
  await expect(page.getByTestId("revenue-net")).toHaveCount(0);
  await expect(page.getByTestId("staff-row")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Lead funnel" })).toHaveCount(0);
  // Every tab still shown.
  const names = await t.getByRole("tab").allInnerTexts();
  for (const name of names) {
    await t.getByRole("tab", { name: name.trim(), exact: true }).click();
    await expect(page.getByText("Loading…")).toHaveCount(0, { timeout: 15_000 });
  }
  // A tab of a module that's off, opened by its address, shows a tab that is on instead (no 403 either).
  await page.goto(`${WEB}/analytics/sales`);
  await expect(page.getByRole("heading", { name: "Reports" })).toBeVisible();
  await expect(page.getByText("Loading…")).toHaveCount(0, { timeout: 15_000 });
  expect(w.bad.filter((x) => x.startsWith("403"))).toEqual([]);
  expect(w.errors).toEqual([]);
});

async function stylistJoins(page: Page, browser: Browser, ownerToken: string) {
  const email = uniqueEmail("stylist");
  expect((await page.request.post(`${API}/invitations`, { headers: { authorization: `Bearer ${ownerToken}`, origin: WEB }, data: { email, role: "staff" } })).status()).toBe(201);
  let link = "";
  for (let i = 0; i < 100 && !link; i++) {
    const m = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}&kind=invitation`)).json()).data[0];
    if (m) link = m.link as string;
    else await new Promise((r) => setTimeout(r, 25));
  }
  const p = await browser.newPage({ locale: "en-GB" });
  await p.emulateMedia({ reducedMotion: "reduce" });
  await p.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
  await p.getByLabel("Your name").fill("Asha");
  await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await p.getByRole("button", { name: "Accept and join" }).click();
  await expect(p.locator('main[data-view="dashboard"]')).toBeVisible();
  return { page: p, email };
}

test("a stylist with reports.own sees only the commission view: no report tabs, no report requests, no 403", async ({ page, browser }) => {
  const s = await salon(page);
  await s.send("patch", `/staff/${s.asha.id}`, { commissionServicePct: "40" });
  await s.send("patch", `/staff/${s.bela.id}`, { commissionServicePct: "30" });
  await s.send("post", "/sales", {
    items: [
      { type: "service", refId: s.cut.id, staffId: s.asha.id },
      { type: "service", refId: s.colour.id, staffId: s.bela.id },
    ],
    payments: [{ method: "cash", amount: "200" }],
  });
  const st = await stylistJoins(page, browser, s.token);
  await sql("UPDATE staff SET user_id = (SELECT id FROM users WHERE email = $1) WHERE id = $2", [st.email, s.asha.id]);
  const w = watch(st.page);
  const reportCalls: string[] = [];
  st.page.on("request", (r) => {
    if (/\/reports\/(?!commissions)/.test(r.url())) reportCalls.push(r.url());
  });
  for (const url of [`${WEB}/analytics`, `${WEB}/analytics/sales`, `${WEB}/analytics/team`, `${WEB}/analytics/commissions`]) {
    await st.page.goto(url);
    await expect(st.page.getByTestId("commission-row")).toHaveCount(1, { timeout: 15_000 });
    await expect(st.page.getByTestId("commission-row")).toContainText("Asha");
    await expect(st.page.getByText("Bela")).toHaveCount(0);
    await expect(st.page.getByRole("tablist", { name: "Report sections" })).toHaveCount(0);
    await expect(st.page.getByRole("tablist", { name: "Date range" })).toHaveCount(0);
  }
  expect(reportCalls).toEqual([]);
  expect(w.bad).toEqual([]);
  await st.page.close();
});

test("HTML in names is shown as text, never run", async ({ page }) => {
  const s = await salon(page);
  const evil = '<img src=x onerror="window.__qa15=1">';
  await sql("UPDATE staff SET name = $2 WHERE id = $1", [s.asha.id, `Asha ${evil}`]);
  await sql("UPDATE services SET name = $2 WHERE id = $1", [s.cut.id, "<b>Bold</b> cut"]);
  await sql("UPDATE branches SET name = $2 WHERE tenant_id = $1 AND is_default", [s.tenantId, "<i>Main</i>"]);
  const lead = (await sql<{ id: string }>("SELECT id FROM lead_stages WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY sort LIMIT 1", [s.tenantId]))[0]!;
  await sql("UPDATE lead_stages SET name = $2 WHERE id = $1", [lead.id, "<script>window.__qa15=2</script>New"]);
  await sql("INSERT INTO leads (tenant_id, name, stage_id) VALUES ($1, 'L', $2)", [s.tenantId, lead.id]);
  await s.send("post", "/sales", { items: [{ type: "service", refId: s.cut.id, staffId: s.asha.id }], payments: [{ method: "cash", amount: "56.50" }] });
  const w = watch(page);
  await page.goto(`${WEB}/analytics`);
  await expect(page.getByTestId("staff-row").filter({ hasText: evil })).toBeVisible({ timeout: 15_000 });
  await tabs(page).getByRole("tab", { name: "Sales", exact: true }).click();
  await expect(page.getByTestId("service-row").filter({ hasText: "<b>Bold</b> cut" })).toBeVisible();
  await expect(page.getByText("<i>Main</i>").first()).toBeVisible();
  await tabs(page).getByRole("tab", { name: "Team", exact: true }).click();
  await expect(page.getByText(evil).first()).toBeVisible();
  await tabs(page).getByRole("tab", { name: "Marketing", exact: true }).click();
  await expect(page.getByText("Loading…")).toHaveCount(0, { timeout: 15_000 });
  expect(await page.evaluate(() => (window as unknown as { __qa15?: number }).__qa15)).toBeUndefined();
  expect(await page.locator(".analytics b:text-is('Bold'), .analytics img[src='x'], .analytics i:text-is('Main')").count()).toBe(0);
  expect(w.errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
});

test("a 500 on one report shows its error card, the rest still load, and Try again recovers (Sales and Team tabs)", async ({ page }) => {
  test.setTimeout(90_000); // several react-query retry/backoff waits in a row
  const s = await salon(page);
  await s.send("post", "/sales", { items: [{ type: "service", refId: s.cut.id, staffId: s.asha.id }], payments: [{ method: "cash", amount: "56.50" }] });
  const sv = await s.get("/reports/services");
  let fail = true;
  await page.route(/\/api\/v1\/reports\/(services|no-shows)\?/, (r) =>
    fail ? r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL", message: "QA outage" } }) }) : r.continue(),
  );
  await page.goto(`${WEB}/analytics/sales`);
  const err = page.getByTestId("report-error");
  await expect(err).toHaveCount(1, { timeout: 15_000 });
  await expect(err).toContainText("This report couldn't be loaded");
  await expect(page.getByTestId("sales-net")).toBeVisible();
  await tabs(page).getByRole("tab", { name: "Team", exact: true }).click();
  await expect(page.getByTestId("report-error")).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByTestId("staff-row").first()).toBeVisible();
  // Try again while it still fails: the error stays (no blank card, no crash).
  await page.getByTestId("report-error").getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("report-error")).toHaveCount(1);
  await expect(page.getByTestId("report-error")).toContainText("This report couldn't be loaded", { timeout: 15_000 });
  fail = false;
  // (react-query may already have refetched by itself; else Try again does it)
  const still = page.getByTestId("report-error").getByRole("button", { name: "Try again" });
  if (await still.count()) await still.click({ timeout: 3_000 }).catch(() => undefined);
  await expect(page.getByTestId("report-error")).toHaveCount(0, { timeout: 15_000 });
  await tabs(page).getByRole("tab", { name: "Sales", exact: true }).click();
  // The services card was cached as failed: it recovers with its own Try again too.
  const left = page.getByTestId("report-error");
  if (await left.count()) await left.getByRole("button", { name: "Try again" }).click({ timeout: 3_000 }).catch(() => undefined);
  await expect(page.getByTestId("service-row").filter({ hasText: "Signature cut" })).toContainText(amt(sv.data[0].net), { timeout: 15_000 });
  await expect(page.getByTestId("report-error")).toHaveCount(0);
});

