// Phase 13 edge cases (QA), browser side: every AI & Calls page and the client's Calls tab say so when the API fails
// (a 500, intercepted) instead of showing an empty page; the empty states of a new salon; and who sees what: the front
// desk sees only Calls, a member without calls.listen sees no Calls tab (but may still "Call with AI"), staff don't
// see AI & Calls at all.
import { type Browser, expect, type Page, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, type Owner, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const OUTAGE = "QA outage: the API is down";
/** Every request matching `re` answers 500 with the API's error shape. */
async function fail(page: Page, re: RegExp) {
  await page.route(re, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL", message: OUTAGE } }) }));
}
const auth = (owner: Owner) => ({ authorization: `Bearer ${owner.token}`, origin: WEB });
async function addClient(page: Page, owner: Owner, phone: string | null = "+919800000021") {
  const r = await page.request.post(`${API}/clients`, { headers: auth(owner), data: { firstName: "Asha", lastName: "Rao", ...(phone ? { phone } : {}) } });
  expect(r.ok(), await r.text()).toBeTruthy();
  return ((await r.json()) as { id: string }).id;
}
async function mailLink(page: Page, to: string): Promise<string> {
  for (let i = 0; i < 200; i++) {
    const m = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=invitation`)).json()).data[0];
    if (m) return m.link as string;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no invitation to ${to}`);
}
/** Invites a member with this role and signs them in, in a page of their own. */
async function join(page: Page, browser: Browser, owner: Owner, role: "receptionist" | "staff"): Promise<{ page: Page; email: string }> {
  const email = uniqueEmail(role);
  expect((await page.request.post(`${API}/invitations`, { headers: auth(owner), data: { email, role } })).status()).toBe(201);
  const link = await mailLink(page, email);
  const member = await browser.newPage();
  await member.emulateMedia({ reducedMotion: "reduce" });
  await member.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
  await member.getByLabel("Your name").fill(`Sam ${role}`);
  await member.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await member.getByRole("button", { name: "Accept and join" }).click();
  await expect(member.locator('main[data-view="dashboard"]')).toBeVisible();
  return { page: member, email };
}
const rail = (page: Page) => page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "AI & Calls" });

test.describe("AI & Calls when the API fails (500)", () => {
  test("Calls shows the error, not 'No calls yet'", async ({ page }) => {
    await registerOwner(page);
    await fail(page, /\/api\/v1\/calls(\?|$)/);
    await page.goto(`${WEB}/ai`);
    await expect(page.getByRole("alert").filter({ hasText: OUTAGE })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("No calls yet")).toHaveCount(0);
  });

  test("AI receptionist shows the error with Try again, not the empty page", async ({ page }) => {
    await registerOwner(page);
    await fail(page, /\/api\/v1\/agents(\?|$)/);
    await page.goto(`${WEB}/ai/agent`);
    await expect(page.getByRole("alert").filter({ hasText: OUTAGE })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(page.getByText("No AI receptionist yet")).toHaveCount(0);
    // The API comes back: Try again shows the page.
    await page.unroute(/\/api\/v1\/agents(\?|$)/);
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("No AI receptionist yet")).toBeVisible();
  });

  test("Phone numbers shows the error with Try again, not 'No phone numbers yet'", async ({ page }) => {
    await registerOwner(page);
    await fail(page, /\/api\/v1\/phone-numbers(\?|$)/);
    await page.goto(`${WEB}/ai/numbers`);
    await expect(page.getByRole("alert").filter({ hasText: OUTAGE })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(page.getByText("No phone numbers yet")).toHaveCount(0);
  });

  test("Knowledge base shows the error for the knowledge and for the FAQs, not 'No FAQs yet'", async ({ page }) => {
    await registerOwner(page);
    await fail(page, /\/api\/v1\/kb(\/faqs)?(\?|$)/);
    await page.goto(`${WEB}/ai/knowledge`);
    await expect(page.getByRole("alert").filter({ hasText: OUTAGE })).toHaveCount(2, { timeout: 15_000 });
    await expect(page.getByText("No FAQs yet")).toHaveCount(0);
  });

  test("Sync now failing shows the error", async ({ page }) => {
    await registerOwner(page);
    await fail(page, /\/api\/v1\/kb\/sync-from-crm/);
    await page.goto(`${WEB}/ai/knowledge`);
    await expect(page.getByTestId("kb-status")).toBeVisible({ timeout: 15_000 });
    await page.getByRole("button", { name: "Sync now" }).click();
    await expect(page.getByRole("alert").filter({ hasText: OUTAGE })).toBeVisible({ timeout: 15_000 });
  });

  test("a client's Calls tab shows the error, not 'No calls yet'", async ({ page }) => {
    const owner = await registerOwner(page);
    const id = await addClient(page, owner);
    await fail(page, new RegExp(`/api/v1/clients/${id}/calls`));
    await page.goto(`${WEB}/contacts/${id}`);
    await page.getByRole("tablist", { name: "Profile sections" }).getByRole("tab", { name: "Calls" }).click();
    await expect(page.getByRole("alert").filter({ hasText: OUTAGE })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("No calls yet")).toHaveCount(0);
  });

  test("Call with AI failing keeps the dialog open with the error, and queues nothing", async ({ page }) => {
    const owner = await registerOwner(page);
    const id = await addClient(page, owner);
    await fail(page, new RegExp(`/api/v1/clients/${id}/outbound-calls`));
    await page.goto(`${WEB}/contacts/${id}`);
    await page.getByRole("button", { name: "Call with AI" }).click();
    const dialog = page.getByRole("dialog", { name: "Call with AI" });
    await dialog.getByRole("button", { name: "Queue the call" }).click();
    await expect(dialog.getByRole("alert").filter({ hasText: OUTAGE })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Call to Asha Rao queued")).toHaveCount(0);
    expect(await sql("SELECT id FROM outbound_calls WHERE tenant_id = $1", [owner.tenantId])).toEqual([]);
  });
});

test.describe("empty states", () => {
  test("a new salon: no calls, no receptionist, no numbers, no FAQs, knowledge not yet synced or queued", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/ai`);
    await expect(page.getByText("No calls yet")).toBeVisible();
    await page.goto(`${WEB}/ai/agent`);
    await expect(page.getByText("No AI receptionist yet")).toBeVisible();
    await expect(page.getByTestId("ai-test-call")).toHaveCount(0);
    await page.goto(`${WEB}/ai/numbers`);
    await expect(page.getByText("No phone numbers yet")).toBeVisible();
    await expect(page.getByTestId("number-row")).toHaveCount(0);
    await page.goto(`${WEB}/ai/knowledge`);
    await expect(page.getByText("No FAQs yet")).toBeVisible();
    await expect(page.getByTestId("faq")).toHaveCount(0);
  });

  test("a client without a phone has no Call with AI button; a client with only a queued call shows it, not 'No calls yet'", async ({ page }) => {
    const owner = await registerOwner(page);
    const silent = await addClient(page, owner, null);
    await page.goto(`${WEB}/contacts/${silent}`);
    await expect(page.getByRole("heading", { name: "Asha Rao", level: 1 })).toBeVisible();
    await expect(page.getByRole("button", { name: "Call with AI" })).toHaveCount(0);

    const id = await addClient(page, owner);
    await sql("INSERT INTO outbound_calls (tenant_id, client_id, reason, scheduled_at, status) VALUES ($1, $2, 'FEEDBACK', now(), 'pending')", [owner.tenantId, id]);
    await page.goto(`${WEB}/contacts/${id}`);
    await page.getByRole("tablist", { name: "Profile sections" }).getByRole("tab", { name: "Calls" }).click();
    await expect(page.getByTestId("queued-call")).toHaveCount(1);
    await expect(page.getByText("No calls yet")).toHaveCount(0);
  });
});

test.describe("who sees what", () => {
  test("the front desk sees AI & Calls with Calls only; the set-up pages fall back to Calls", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const desk = await join(page, browser, owner, "receptionist");
    await expect(rail(desk.page)).toBeVisible();
    await rail(desk.page).click();
    await expect(desk.page.getByText("No calls yet")).toBeVisible();
    await expect(desk.page.getByRole("tablist", { name: "AI & Calls" })).toHaveCount(0);
    for (const p of ["agent", "numbers", "knowledge"]) {
      await desk.page.goto(`${WEB}/ai/${p}`);
      await expect(desk.page.getByText("No calls yet")).toBeVisible();
      await expect(desk.page.getByText("No AI receptionist yet")).toHaveCount(0);
      await expect(desk.page.getByText("No phone numbers yet")).toHaveCount(0);
      await expect(desk.page.getByText("No FAQs yet")).toHaveCount(0);
    }
    await desk.page.close();
  });

  test("a member without calls.listen sees no Calls tab and no AI & Calls, but may still Call with AI", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const id = await addClient(page, owner);
    const desk = await join(page, browser, owner, "receptionist");
    const [m] = await sql<{ id: string }>("SELECT m.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [desk.email]);
    const r = await page.request.patch(`${API}/members/${m!.id}`, { headers: auth(owner), data: { permissions: { grant: [], revoke: ["calls.listen"] } } });
    expect(r.status(), await r.text()).toBe(200);

    await desk.page.goto(`${WEB}/contacts/${id}`);
    await expect(desk.page.getByRole("heading", { name: "Asha Rao", level: 1 })).toBeVisible();
    const tabs = desk.page.getByRole("tablist", { name: "Profile sections" });
    await expect(tabs.getByRole("tab", { name: "Timeline" })).toBeVisible();
    await expect(tabs.getByRole("tab", { name: "Calls" })).toHaveCount(0);
    await expect(rail(desk.page)).toHaveCount(0);
    // calls.trigger is still theirs.
    await desk.page.getByRole("button", { name: "Call with AI" }).click();
    const dialog = desk.page.getByRole("dialog", { name: "Call with AI" });
    await dialog.getByRole("button", { name: "Queue the call" }).click();
    await expect(desk.page.getByText("Call to Asha Rao queued")).toBeVisible();
    await expect(tabs.getByRole("tab", { name: "Calls" })).toHaveCount(0);
    await desk.page.close();
  });

  test("staff don't see AI & Calls, and /ai doesn't show them the salon's calls", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const staff = await join(page, browser, owner, "staff");
    await expect(rail(staff.page)).toHaveCount(0);
    await staff.page.goto(`${WEB}/ai`);
    await expect(staff.page.getByTestId("call-row")).toHaveCount(0);
    await expect(staff.page.getByText("No calls yet")).toHaveCount(0);
    await staff.page.close();
  });
});
