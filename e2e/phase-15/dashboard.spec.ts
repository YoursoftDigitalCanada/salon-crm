// Phase 15 (Dev B): the home page on real data (GET /reports/dashboard). A new salon shows zeros and none of the
// theme's demo cards; a salon with a booking, a paid sale, a lead, a review and a stylist's target shows those numbers;
// the front desk sees the day but never money; a stylist sees only their own appointments and no money.
import { type Browser, expect, type Page, test } from "@playwright/test";
import { API, type Owner, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";
import { sql } from "./sql";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function mailLink(page: Page, to: string): Promise<string> {
  for (let i = 0; i < 200; i++) {
    const m = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=invitation`)).json()).data[0];
    if (m) return m.link as string;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no invitation to ${to}`);
}

/** A team member joins by invitation in a browser page of their own (as e2e/phase-14/notifications.spec.ts). */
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
  await expect(p.locator('main[data-view="dashboard"]')).toBeVisible();
  return { page: p, email };
}

const DEMO = ["Go premium", "people on your site", "teammates online", "Won vs lost", "Assignments", "Add new assignment", "No pending invites", "Add board", "Lumen Labs", "James Carter"];
const main = (p: Page) => p.locator('main[data-view="dashboard"]');

test.describe("home dashboard", () => {
  test("a new salon: zeros from the API, none of the theme's demo cards", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await registerOwner(page);
    await page.goto(`${WEB}/`);
    await expect(main(page).locator('[data-kpi="revenue"] .kpi-val')).toHaveAttribute("data-value", "0");
    await expect(main(page).locator('[data-kpi="appointments"] .kpi-val')).toHaveAttribute("data-value", "0");
    await expect(main(page).getByText("No appointments today")).toBeVisible();
    await expect(main(page).getByText("No leads yet this month.")).toBeVisible();
    await expect(main(page).getByText("Nothing due today")).toBeVisible();
    // No stylist has a target yet: no goals cards.
    await expect(main(page).getByText("Team targets")).toHaveCount(0);
    const text = await main(page).innerText();
    expect(text).not.toMatch(/\bNaN\b|Infinity|undefined/);
    for (const s of DEMO) expect(text, s).not.toContain(s);
    expect(errors).toEqual([]);
  });

  test("real numbers for the owner; the front desk sees no money; a stylist sees only their own day", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const desk = await joins(page, browser, owner, "receptionist", "Fran Desk");
    const stylist = await joins(page, browser, owner, "staff", "Asha Stylist");
    const auth = { authorization: `Bearer ${owner.token}`, origin: WEB };

    // Asha is a stylist with a login and a 30,000.00 monthly target; Ben has no login.
    const members = await (await page.request.get(`${API}/members`, { headers: auth })).json();
    const memberId = (members.data ?? members).find((m: { email: string }) => m.email === stylist.email).id as string;
    const asha = await (await page.request.post(`${API}/staff`, { headers: auth, data: { name: "Asha Stylist", memberId } })).json();
    const ben = await (await page.request.post(`${API}/staff`, { headers: auth, data: { name: "Ben Barber" } })).json();
    const t = owner.tenantId;
    await sql("UPDATE staff SET monthly_target = 30000 WHERE id = $1", [asha.id]);
    const [{ id: branchId }] = await sql<{ id: string }>("SELECT id FROM branches WHERE tenant_id = $1 LIMIT 1", [t]);
    const [{ id: serviceId }] = await sql<{ id: string }>("INSERT INTO services (tenant_id, name, duration_min) VALUES ($1, 'Haircut', 30) RETURNING id", [t]);
    const [{ id: riya }] = await sql<{ id: string }>("INSERT INTO clients (tenant_id, first_name, last_name) VALUES ($1, 'Riya', 'Kapoor') RETURNING id", [t]);
    const [{ id: meera }] = await sql<{ id: string }>("INSERT INTO clients (tenant_id, first_name, last_name) VALUES ($1, 'Meera', 'Iyer') RETURNING id", [t]);
    // Two bookings starting now (always the salon's today): Riya with Asha, Meera with Ben.
    for (const [ref, client, staff] of [
      ["E2E15A", riya, asha.id],
      ["E2E15B", meera, ben.id],
    ]) {
      const [a] = await sql<{ id: string }>(
        "INSERT INTO appointments (tenant_id, branch_id, ref_code, status, client_id, starts_at, ends_at) VALUES ($1, $2, $3, 'confirmed', $4, now(), now() + interval '30 minutes') RETURNING id",
        [t, branchId, `${ref}${Date.now() % 100000}`, client],
      );
      await sql("INSERT INTO appointment_items (tenant_id, appointment_id, service_id, staff_id, starts_at, ends_at, duration_min) VALUES ($1, $2, $3, $4, now(), now() + interval '30 minutes', 30)", [t, a.id, serviceId, staff]);
    }
    // A paid sale of 1,180.00 (180.00 tax) by Asha, a lead from Instagram, a 5-star review.
    const [sale] = await sql<{ id: string }>("INSERT INTO sales (tenant_id, branch_id, status, subtotal, total, paid_total, closed_at) VALUES ($1, $2, 'paid', 1180, 1180, 1180, now()) RETURNING id", [t, branchId]);
    await sql("INSERT INTO sale_items (tenant_id, sale_id, item_type, name, unit_price, total, tax, staff_id) VALUES ($1, $2, 'service', 'Haircut', 1180, 1180, 180, $3)", [t, sale.id, asha.id]);
    await sql("INSERT INTO payments (tenant_id, sale_id, method, amount) VALUES ($1, $2, 'cash', 1180)", [t, sale.id]);
    await sql("INSERT INTO leads (tenant_id, name, source) VALUES ($1, 'Walk-by lead', 'instagram')", [t]);
    await sql("INSERT INTO reviews (tenant_id, rating) VALUES ($1, 5)", [t]);

    // The owner.
    await page.goto(`${WEB}/`);
    const m = main(page);
    await expect(m.locator('[data-kpi="revenue"] .kpi-val')).toHaveAttribute("data-value", "1180");
    await expect(m.locator('[data-kpi="revenue"] .kpi-val')).toContainText("1,180.00");
    await expect(m.locator('[data-kpi="appointments"] .kpi-val')).toHaveAttribute("data-value", "2");
    await expect(m.locator('[data-kpi="clients"] .kpi-val')).toHaveAttribute("data-value", "2");
    await expect(m.getByText("Today’s appointments")).toBeVisible();
    await expect(m.getByTestId("today-progress")).toHaveText("0 of 2 done");
    await expect(m.locator(".as h4")).toHaveText(/Riya Kapoor|Meera Iyer/);
    await expect(m.locator(".src-legend")).toContainText("Instagram");
    await expect(m.getByTestId("review-average")).toContainText("5.0");
    await expect(m.getByTestId("revenue-total")).toHaveAttribute("data-value", "1180");
    // Goals: Asha's 1,000.00 before tax against 30,000.00.
    await expect(m.locator('[data-goal="sales"]')).toContainText("1,000.00 so far");
    await expect(m.locator('[data-goal="sales"]')).toContainText("of ₹30,000.00");
    await expect(m.locator(".tg-card")).toContainText("Asha Stylist");
    expect(await m.innerText()).not.toMatch(/\bNaN\b|Infinity|undefined/);

    // The front desk: the salon's day, no money anywhere.
    await desk.page.goto(`${WEB}/`);
    const d = main(desk.page);
    await expect(d.locator('[data-kpi="appointments"] .kpi-val')).toHaveAttribute("data-value", "2");
    await expect(d.locator('[data-kpi="revenue"]')).toHaveCount(0);
    await expect(d.locator('[data-kpi="noshow"]')).toHaveCount(0);
    await expect(d.getByText("Revenue overview")).toHaveCount(0);
    await expect(d.locator('[data-goal="sales"]')).toHaveCount(0);
    await expect(d.locator(".tg-card")).toHaveCount(0);
    expect(await d.innerText()).not.toContain("1,180");

    // The stylist: only Asha's appointment, no money, no clients or reviews figures.
    await stylist.page.goto(`${WEB}/`);
    const s = main(stylist.page);
    await expect(s.getByText("My appointments today").first()).toBeVisible();
    await expect(s.locator('[data-kpi="appointments"] .kpi-val')).toHaveAttribute("data-value", "1");
    await expect(s.locator(".as h4")).toHaveText("Riya Kapoor");
    await expect(s.getByText("Meera Iyer")).toHaveCount(0);
    await expect(s.locator('[data-kpi="revenue"]')).toHaveCount(0);
    await expect(s.locator('[data-kpi="clients"]')).toHaveCount(0);
    await expect(s.getByText("Satisfaction")).toHaveCount(0);
    expect(await s.innerText()).not.toContain("1,180");
    await desk.page.close();
    await stylist.page.close();
  });
});
