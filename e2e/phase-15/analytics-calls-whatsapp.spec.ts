// Phase 15 (Dev B): the Analytics page's Calls and WhatsApp tabs (plugged in from pages/analytics/sections/). An owner
// sees the salon's call volume, answer rate and outcomes, and its WhatsApp delivery and read rates and Meta's charges,
// from GET /reports/calls and /reports/whatsapp; the calls report downloads as CSV; the front desk gets neither.
import { expect, test } from "@playwright/test";
import { API, PASSWORD, registerOwner, uniqueEmail, uniqueIp, WEB } from "../support/session";
import { sql } from "./sql";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test.describe("analytics: calls and WhatsApp", () => {
  test("an owner sees the salon's calls and WhatsApp numbers, and downloads them", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const owner = await registerOwner(page);
    const t = owner.tenantId;
    const [{ id: agent }] = await sql<{ id: string }>("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', 'live') RETURNING id", [t]);
    const call = async (direction: string, status: string, answeredBy: string | null, duration: number | null) =>
      (
        await sql<{ id: string }>(
          `INSERT INTO calls (tenant_id, agent_id, direction, from_e164, to_e164, provider, provider_call_sid, status, answered_by, answered_at, started_at, duration_s)
           VALUES ($1, $2, $3, '+919800000001', '+14165550100', 'twilio', $4, $5, $6, CASE WHEN $6::text IS NULL THEN NULL ELSE now() END, now(), $7) RETURNING id`,
          [t, agent, direction, `CA-e2e15-${Date.now()}-${Math.random()}`, status, answeredBy, duration],
        )
      )[0]!.id;
    const answered = await call("inbound", "completed", "ai", 90);
    await sql("INSERT INTO call_summaries (tenant_id, call_id, summary, sentiment, outcome) VALUES ($1, $2, 'Asked about prices.', 'positive', 'info')", [t, answered]);
    await call("inbound", "completed", "salon", 30);
    await call("inbound", "no_answer", null, null);
    await call("inbound", "busy", null, null);
    // WhatsApp: five reminders: one read, two delivered, one Meta took and then reported failed (it has Meta's id), and
    // one that failed before Meta took it (no id: not sent; review fix, it used to count as sent).
    for (const [i, [status, providerId]] of ([["read", "wamid.a"], ["delivered", "wamid.b"], ["delivered", "wamid.c"], ["failed", "wamid.d"], ["failed", null]] as const).entries())
      await sql(
        "INSERT INTO notification_log (tenant_id, event, channel, recipient, status, dedupe_key, provider_id, created_at, sent_at) VALUES ($1, 'reminder_24h', 'whatsapp', '+919800000001', $2, $3, $4, now(), $5)",
        [t, status, `e2e15:${t}:${i}`, providerId, providerId ? new Date().toISOString() : null],
      );

    await page.goto(`${WEB}/analytics/calls`);
    const calls = page.getByTestId("calls-section");
    await expect(calls.locator('[data-kpi="calls"]')).toHaveAttribute("data-value", "4");
    // 2 answered of 4 inbound calls that ended.
    await expect(calls.locator('[data-kpi="answerRate"]')).toHaveText("50.0%");
    await expect(calls.getByTestId("calls-breakdown")).toContainText("Answered by the AI1");
    await expect(calls.getByTestId("calls-breakdown")).toContainText("Talk time2m 00s");
    await expect(calls).toContainText("Information");
    await expect(calls).toContainText("Positive");
    // No active number yet: the page says the receptionist isn't answering.
    await expect(calls).toContainText("The AI receptionist isn’t answering yet");

    // CSV of the same report.
    await calls.getByRole("button", { name: "Download" }).click();
    const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: "Download CSV" }).click()]);
    expect(file.suggestedFilename()).toMatch(/^calls-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv$/);

    await page.goto(`${WEB}/analytics/whatsapp`);
    const wa = page.getByTestId("whatsapp-section");
    await expect(wa.locator('[data-kpi="sent"]')).toHaveAttribute("data-value", "4");
    await expect(wa).toContainText("1 failed · 1 not sent");
    // Delivered (or read) 3 of 4 sent; read 1 of those 3.
    await expect(wa.locator('[data-kpi="deliveryRate"]')).toHaveText("75.0%");
    await expect(wa).toContainText("Read rate 33.3%");
    await expect(wa).toContainText("Reminder 24h");
    await expect(wa).toContainText("No WhatsApp number is connected right now");
    expect(await page.locator("main").innerText()).not.toMatch(/\bNaN\b|Infinity|undefined/);

    expect(errors).toEqual([]);
  });

  test("the front desk has no Calls or WhatsApp reports", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const auth = { authorization: `Bearer ${owner.token}`, origin: WEB };
    const email = uniqueEmail("desk");
    expect((await page.request.post(`${API}/invitations`, { headers: auth, data: { email, role: "receptionist" } })).status()).toBe(201);
    let link = "";
    for (let i = 0; i < 200 && !link; i++) {
      link = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}&kind=invitation`)).json()).data[0]?.link ?? "";
      if (!link) await new Promise((r) => setTimeout(r, 25));
    }
    const token = new URL(link).searchParams.get("token")!;
    const acc = await page.request.post(`${API}/invitations/${token}/accept`, { headers: { origin: WEB, "x-forwarded-for": uniqueIp() }, data: { name: "Fran Desk", password: PASSWORD } });
    expect(acc.status()).toBe(200);
    const desk = { authorization: `Bearer ${(await acc.json()).accessToken}`, origin: WEB };
    expect((await page.request.get(`${API}/reports/calls`, { headers: auth })).status()).toBe(200);
    expect((await page.request.get(`${API}/reports/calls`, { headers: desk })).status()).toBe(403);
    expect((await page.request.get(`${API}/reports/whatsapp`, { headers: desk })).status()).toBe(403);
    expect((await page.request.get(`${API}/reports/calls`, { headers: { origin: WEB } })).status()).toBe(401);

    // On screen (review fix): the front desk has no Reports page, so no Calls or WhatsApp tab, and the tabs' addresses
    // show neither section.
    const p = await browser.newPage({ locale: "en-GB" });
    await p.emulateMedia({ reducedMotion: "reduce" });
    await p.goto(`${WEB}/login`);
    await p.getByLabel("Email").fill(email);
    await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await p.getByRole("button", { name: "Sign in" }).click();
    await expect(p.locator('main[data-view="dashboard"]')).toBeVisible();
    await expect(p.getByRole("tab", { name: "Calls", exact: true })).toHaveCount(0);
    await expect(p.getByRole("tab", { name: "WhatsApp", exact: true })).toHaveCount(0);
    // No reports.all: the top bar's "Export data" (it opens Analytics) is hidden.
    await expect(p.locator(".topbar").getByRole("button", { name: "Export data" })).toHaveCount(0);
    for (const tab of ["calls", "whatsapp"]) {
      await p.goto(`${WEB}/analytics/${tab}`);
      await expect(p.locator("main")).toBeVisible();
      await expect(p.getByTestId(`${tab}-section`)).toHaveCount(0);
      await expect(p.getByRole("tablist", { name: "Report sections" })).toHaveCount(0);
    }
    await p.close();
  });

  test("a stylist (own reports only) sees Analytics without the Calls and WhatsApp tabs", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const email = uniqueEmail("stylist");
    expect((await page.request.post(`${API}/invitations`, { headers: { authorization: `Bearer ${owner.token}`, origin: WEB }, data: { email, role: "staff" } })).status()).toBe(201);
    let link = "";
    for (let i = 0; i < 200 && !link; i++) {
      link = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}&kind=invitation`)).json()).data[0]?.link ?? "";
      if (!link) await new Promise((r) => setTimeout(r, 25));
    }
    const p = await browser.newPage({ locale: "en-GB" });
    await p.emulateMedia({ reducedMotion: "reduce" });
    await p.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
    await p.getByLabel("Your name").fill("Asha Stylist");
    await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await p.getByRole("button", { name: "Accept and join" }).click();
    await expect(p.locator('main[data-view="dashboard"]')).toBeVisible();
    await p.goto(`${WEB}/analytics`);
    await expect(p.locator('main[data-view="analytics"]')).toBeVisible();
    await expect(p.getByRole("tab", { name: "Calls", exact: true })).toHaveCount(0);
    await expect(p.getByRole("tab", { name: "WhatsApp", exact: true })).toHaveCount(0);
    await p.goto(`${WEB}/analytics/calls`);
    await expect(p.locator('main[data-view="analytics"]')).toBeVisible();
    await expect(p.getByTestId("calls-section")).toHaveCount(0);
    await p.close();
  });
});
