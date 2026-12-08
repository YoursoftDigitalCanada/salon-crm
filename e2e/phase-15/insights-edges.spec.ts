// QA edge cases for Phase 15 (Dev B) in the browser: the Home dashboard and the Analytics page's Calls and WhatsApp
// sections. An empty salon shows zeros and empty states (none of the theme's demo figures); a stylist's Home shows no
// money anywhere; a 500 from the API shows an error with "Try again", which recovers; HTML in a client's, service's,
// stylist's or message kind's name is shown as text, never run.
import { type Browser, expect, type Page, test } from "@playwright/test";
import { API, type Owner, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";
import { sql } from "./sql";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const main = (p: Page) => p.locator("main");
const home = (p: Page) => p.locator('main[data-view="dashboard"]');
/** The theme's demo cards and figures that must never show (Dev B's list and the theme's KPI / CSAT labels). */
const DEMO = [
  "Go premium",
  "people on your site",
  "teammates online",
  "Won vs lost",
  "Add new assignment",
  "Add board",
  "Lumen Labs",
  "James Carter",
  "Deals won",
  "Win rate",
  "Total revenue",
  "Promoters",
  "Detractors",
  "NPS",
];

async function mailLink(page: Page, to: string): Promise<string> {
  for (let i = 0; i < 200; i++) {
    const m = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=invitation`)).json()).data[0];
    if (m) return m.link as string;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no invitation to ${to}`);
}

/** A team member joins by invitation in a browser page of their own (as Dev B's dashboard.spec.ts). */
async function joins(page: Page, browser: Browser, owner: Owner, role: string, name: string): Promise<{ page: Page; email: string }> {
  const email = uniqueEmail(role);
  expect((await page.request.post(`${API}/invitations`, { headers: { authorization: `Bearer ${owner.token}`, origin: WEB }, data: { email, role } })).status()).toBe(201);
  const link = await mailLink(page, email);
  const p = await browser.newPage({ locale: "en-GB" });
  await p.emulateMedia({ reducedMotion: "reduce" });
  await p.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
  await p.getByLabel("Your name").fill(name);
  await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await p.getByRole("button", { name: "Accept and join" }).click();
  await expect(home(p)).toBeVisible();
  return { page: p, email };
}

async function branchOf(tenantId: string) {
  return (await sql<{ id: string }>("SELECT id FROM branches WHERE tenant_id = $1 LIMIT 1", [tenantId]))[0]!.id;
}
/** A sale paid in full now (total tax included), with a service line by `staffId`. */
async function paidSale(tenantId: string, total: string, tax: string, staffId: string) {
  const [s] = await sql<{ id: string }>("INSERT INTO sales (tenant_id, branch_id, status, subtotal, total, paid_total, closed_at) VALUES ($1, $2, 'paid', $3, $3, $3, now()) RETURNING id", [
    tenantId,
    await branchOf(tenantId),
    total,
  ]);
  await sql("INSERT INTO sale_items (tenant_id, sale_id, item_type, name, unit_price, total, tax, staff_id) VALUES ($1, $2, 'service', 'Cut', $3, $3, $4, $5)", [tenantId, s!.id, total, tax, staffId]);
  await sql("INSERT INTO payments (tenant_id, sale_id, method, amount) VALUES ($1, $2, 'cash', $3)", [tenantId, s!.id, total]);
}

test.describe("phase 15 insights: edge cases", () => {
  test("an empty salon: zeros and empty states on Home, Calls and WhatsApp; no demo figures, no NaN", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await registerOwner(page);

    await page.goto(`${WEB}/`);
    const m = home(page);
    await expect(m.locator('[data-kpi="revenue"] .kpi-val')).toHaveAttribute("data-value", "0");
    await expect(m.locator('[data-kpi="appointments"] .kpi-val')).toHaveAttribute("data-value", "0");
    await expect(m.locator('[data-kpi="clients"] .kpi-val')).toHaveAttribute("data-value", "0");
    // No-show rate with nothing completed or missed: a dash, not 0.0% or NaN%.
    await expect(m.locator('[data-kpi="noshow"] .kpi-val')).toHaveText("—");
    await expect(m.getByText("No appointments today")).toBeVisible();
    await expect(m.getByText("No leads yet this month.")).toBeVisible();
    await expect(m.getByTestId("revenue-total")).toHaveAttribute("data-value", "0");
    await expect(m.locator('[data-goal="sales"]')).toHaveCount(0);
    await expect(m.locator(".tg-card")).toHaveCount(0);
    const text = await m.innerText();
    expect(text).not.toMatch(/\bNaN\b|Infinity|undefined|\bnull\b/);
    for (const s of DEMO) expect(text, s).not.toContain(s);

    await page.goto(`${WEB}/analytics/calls`);
    const calls = page.getByTestId("calls-section");
    await expect(calls.locator('[data-kpi="calls"]')).toHaveAttribute("data-value", "0");
    await expect(calls.locator('[data-kpi="answerRate"]')).toHaveText("—");
    await expect(calls.locator('[data-kpi="aiRevenue"]')).toHaveAttribute("data-value", "0");
    await expect(calls.getByTestId("calls-breakdown")).toContainText("Talk time0s"); // a sum: zero, not a dash
    await expect(calls.getByTestId("calls-breakdown")).toContainText("Average call—");
    await expect(calls).toContainText("The AI receptionist isn’t answering yet");
    expect(await calls.innerText()).not.toMatch(/\bNaN\b|Infinity|undefined|\bnull\b/);

    await page.goto(`${WEB}/analytics/whatsapp`);
    const wa = page.getByTestId("whatsapp-section");
    await expect(wa.locator('[data-kpi="sent"]')).toHaveAttribute("data-value", "0");
    await expect(wa.locator('[data-kpi="deliveryRate"]')).toHaveText("—");
    await expect(wa).toContainText("Read rate —");
    await expect(wa).toContainText("No messages in this range.");
    await expect(wa).toContainText("No WhatsApp number is connected right now");
    expect(await wa.innerText()).not.toMatch(/\bNaN\b|Infinity|undefined|\bnull\b/);
    expect(errors).toEqual([]);
  });

  test("a stylist's Home shows no money anywhere, even with sales and targets in the salon", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const stylist = await joins(page, browser, owner, "staff", "Asha Stylist");
    const auth = { authorization: `Bearer ${owner.token}`, origin: WEB };
    const members = await (await page.request.get(`${API}/members`, { headers: auth })).json();
    const memberId = (members.data ?? members).find((x: { email: string }) => x.email === stylist.email).id as string;
    const asha = await (await page.request.post(`${API}/staff`, { headers: auth, data: { name: "Asha Stylist", memberId } })).json();
    const t = owner.tenantId;
    await sql("UPDATE staff SET monthly_target = 30000 WHERE id = $1", [asha.id]);
    const [{ id: serviceId }] = await sql<{ id: string }>("INSERT INTO services (tenant_id, name, duration_min, price) VALUES ($1, 'Haircut', 30, 777.77) RETURNING id", [t]);
    const [{ id: riya }] = await sql<{ id: string }>("INSERT INTO clients (tenant_id, first_name, last_name) VALUES ($1, 'Riya', 'Kapoor') RETURNING id", [t]);
    const [a] = await sql<{ id: string }>(
      "INSERT INTO appointments (tenant_id, branch_id, ref_code, status, client_id, starts_at, ends_at) VALUES ($1, $2, $3, 'completed', $4, now(), now() + interval '30 minutes') RETURNING id",
      [t, await branchOf(t), `QE${Date.now() % 1_000_000}`, riya],
    );
    await sql("INSERT INTO appointment_items (tenant_id, appointment_id, service_id, staff_id, starts_at, ends_at, duration_min, price) VALUES ($1, $2, $3, $4, now(), now() + interval '30 minutes', 30, 777.77)", [
      t,
      a!.id,
      serviceId,
      asha.id,
    ]);
    await paidSale(t, "1180.00", "180.00", asha.id);

    const p = stylist.page;
    const answered = p.waitForResponse((r) => r.url().includes("/reports/dashboard") && r.request().method() === "GET");
    await p.goto(`${WEB}/`);
    const body = await (await answered).json();
    expect(body).toMatchObject({ revenue: null, goals: null, noShowRate: null });
    expect(JSON.stringify(body)).not.toMatch(/1180|777\.77/);
    const s = home(p);
    await expect(s.locator('[data-kpi="appointments"] .kpi-val')).toHaveAttribute("data-value", "1");
    await expect(s.locator(".as h4")).toHaveText("Riya Kapoor");
    await expect(s.locator('[data-kpi="revenue"]')).toHaveCount(0);
    await expect(s.locator('[data-kpi="noshow"]')).toHaveCount(0);
    await expect(s.getByText("Revenue overview")).toHaveCount(0);
    await expect(s.locator('[data-goal="sales"]')).toHaveCount(0);
    await expect(s.locator(".tg-card")).toHaveCount(0);
    await expect(s.getByTestId("revenue-total")).toHaveCount(0);
    const text = await s.innerText();
    // No amount, no currency sign anywhere on the stylist's Home.
    expect(text).not.toMatch(/₹|1,180|1180|1,000\.00|30,000|777/);
    expect(text).not.toMatch(/\bNaN\b|Infinity|undefined/);
    await p.close();
  });

  test("the API answering 500: Home, Calls and WhatsApp show an error with Try again, which recovers", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await registerOwner(page);
    let fail = true;
    let hits = 0;
    await page.route(/\/api\/v1\/reports\/(dashboard|calls|whatsapp)(\?|$)/, async (route) => {
      if (!fail) return route.continue();
      hits++;
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "Something went wrong" } }) });
    });

    await page.goto(`${WEB}/`);
    const m = home(page);
    // The page retries a 5xx twice before it gives up (app/query.ts): allow for the back-off.
    await expect(m.getByText("Couldn’t load the dashboard")).toBeVisible({ timeout: 20_000 });
    expect(hits).toBeGreaterThanOrEqual(1);
    await expect(m.locator('[data-kpi="revenue"]')).toHaveCount(0);
    fail = false;
    await m.getByRole("button", { name: "Try again" }).click();
    await expect(m.locator('[data-kpi="revenue"] .kpi-val')).toHaveAttribute("data-value", "0");
    await expect(m.getByText("Couldn’t load the dashboard")).toHaveCount(0);

    fail = true;
    await page.goto(`${WEB}/analytics/calls`);
    const calls = page.getByTestId("calls-section");
    await expect(calls.getByText("Couldn’t load the calls report")).toBeVisible({ timeout: 20_000 });
    fail = false;
    await calls.getByRole("button", { name: "Try again" }).click();
    await expect(calls.locator('[data-kpi="calls"]')).toHaveAttribute("data-value", "0");

    fail = true;
    await page.goto(`${WEB}/analytics/whatsapp`);
    const wa = page.getByTestId("whatsapp-section");
    await expect(wa.getByText("Couldn’t load the WhatsApp report")).toBeVisible({ timeout: 20_000 });
    fail = false;
    await wa.getByRole("button", { name: "Try again" }).click();
    await expect(wa.locator('[data-kpi="sent"]')).toHaveAttribute("data-value", "0");
    expect(await main(page).innerText()).not.toMatch(/\bNaN\b|Infinity|undefined/);
    expect(errors).toEqual([]);
  });

  test("HTML in client, service, stylist and message-kind names is shown as text, never run", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const owner = await registerOwner(page);
    const t = owner.tenantId;
    const XSS_CLIENT = '<img src="x-client" onerror="window.__xss=1">';
    const XSS_SERVICE = "<script>window.__xss=2</script><b>Cut</b>";
    const XSS_STAFF = '<i onmouseover="window.__xss=3">Ivy</i>';
    const XSS_EVENT = '<img src="x-event" onerror="window.__xss=4">';
    const [{ id: staffId }] = await sql<{ id: string }>("INSERT INTO staff (tenant_id, name) VALUES ($1, $2) RETURNING id", [t, XSS_STAFF]);
    const [{ id: serviceId }] = await sql<{ id: string }>("INSERT INTO services (tenant_id, name, duration_min) VALUES ($1, $2, 30) RETURNING id", [t, XSS_SERVICE]);
    const [{ id: clientId }] = await sql<{ id: string }>("INSERT INTO clients (tenant_id, first_name, last_name) VALUES ($1, $2, '<u>Kapoor</u>') RETURNING id", [t, XSS_CLIENT]);
    const [a] = await sql<{ id: string }>(
      "INSERT INTO appointments (tenant_id, branch_id, ref_code, status, client_id, starts_at, ends_at) VALUES ($1, $2, $3, 'confirmed', $4, now() + interval '5 minutes', now() + interval '35 minutes') RETURNING id",
      [t, await branchOf(t), `QX${Date.now() % 1_000_000}`, clientId],
    );
    await sql("INSERT INTO appointment_items (tenant_id, appointment_id, service_id, staff_id, starts_at, ends_at, duration_min) VALUES ($1, $2, $3, $4, now() + interval '5 minutes', now() + interval '35 minutes', 30)", [
      t,
      a!.id,
      serviceId,
      staffId,
    ]);
    await sql("INSERT INTO leads (tenant_id, name, source) VALUES ($1, 'Lead', $2)", [t, '<img src="x-lead" onerror="window.__xss=5">']);
    await sql("INSERT INTO notification_log (tenant_id, event, channel, recipient, status, dedupe_key, created_at, sent_at) VALUES ($1, $2, 'whatsapp', '+919800000001', 'read', $3, now(), now())", [
      t,
      XSS_EVENT,
      `qx15:${t}`,
    ]);

    await page.goto(`${WEB}/`);
    const m = home(page);
    await expect(m.locator(".as h4")).toContainText('<img src="x-client"');
    await expect(m.locator(".as h4")).toContainText("<u>Kapoor</u>");
    await expect(m.locator(".as-who")).toContainText("<script>window.__xss=2</script><b>Cut</b>");
    await expect(m.locator(".as-who")).toContainText(XSS_STAFF);
    // The week calendar shows the client too.
    await expect(m).toContainText('<img src="x-client"');
    await expect(m.locator('img[src="x-client"], img[src="x-lead"], u, .as b, .as i')).toHaveCount(0);
    await page.mouse.move(10, 10);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();

    await page.goto(`${WEB}/analytics/whatsapp`);
    const wa = page.getByTestId("whatsapp-section");
    await expect(wa.locator('[data-kpi="sent"]')).toHaveAttribute("data-value", "1");
    await expect(wa).toContainText('img src="x-event"');
    await expect(wa.locator('img[src="x-event"]')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    expect(errors).toEqual([]);
  });
});
