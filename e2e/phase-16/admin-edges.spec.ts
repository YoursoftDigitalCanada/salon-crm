// QA edge cases for Phase 16 (Dev B) in the browser: the /admin area and the two dashboard banners.
// - Someone who isn't a platform admin typing /admin is sent back to the dashboard, and the page never asks the API's
//   /admin routes anything (the panel's existence isn't probed for them).
// - While acting as a member, the banner names the real admin and the minutes left; Stop brings the admin's own
//   session back (the panel, no banner, no salon of the member's).
// - A reload during an impersonation ends it in that tab (the token lived only in memory); the server row stays live
//   until it is stopped or expires, and the panel lists it.
// - Announcements are text, never markup or script, and a dismissal survives a reload; another user still sees it.
import { createCipheriv, randomBytes } from "node:crypto";
import path from "node:path";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { totp, totpStep } from "../../apps/api/src/common/totp";
import { sql } from "../support/db";
import { registerOwner, WEB } from "../support/session";

const ADMIN = "platform.admin@demo.test";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

/**
 * Platform admins need 2FA on (review fix). As e2e/phase-16/super-admin.spec.ts does: the seeded admin gets the known
 * test TOTP secret, sealed with the E2E API's ENCRYPTION_KEY (Buffer.alloc(32, 11), playwright config), unless it
 * already has one; the code is made here as an authenticator would.
 */
const E2E_ENCRYPTION_KEY = Buffer.alloc(32, 11);
const TEST_TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
function seal(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", E2E_ENCRYPTION_KEY, iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}

/** Password, then the code step (a code already used in this 30 s window is refused: try the neighbours). */
async function signInWithCode(p: Page, email: string, secret: string) {
  await p.goto(`${WEB}/login`);
  await p.getByLabel("Email").fill(email);
  await p.getByLabel("Password", { exact: true }).fill("correct horse battery");
  await p.getByRole("button", { name: "Sign in" }).click();
  for (let attempt = 0; attempt < 8; attempt++) {
    const step = totpStep(Date.now()) + [0, 1, -1][attempt % 3]!;
    await p.getByLabel("Code").fill(totp(secret, step * 30_000));
    await p.getByRole("button", { name: "Verify" }).click();
    if (await p.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 3_000 }).then(() => true, () => false)) return;
    if (attempt % 3 === 2) await p.waitForTimeout(30_000);
  }
  throw new Error("could not sign in with a code");
}

/**
 * The API refuses a code already used (replay keys mfa:used:<user>:<step> in Redis). Every phase-16 spec signs the same
 * admin in, so this file gives back the codes it used right after signing in (as apps/api/test/support.ts's testTotp
 * does): otherwise a later spec's sign-in in the same 30 s window runs out of codes and waits past its timeout.
 */
// ioredis lives in the API's dependencies, as pg does for ../support/db.ts.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Redis } = require(require.resolve("ioredis", { paths: [path.resolve(__dirname, "../../apps/api")] })) as typeof import("ioredis");
function e2eRedisUrl(): string {
  if (process.env.E2E_REDIS_URL) return process.env.E2E_REDIS_URL;
  const u = new URL(process.env.REDIS_URL ?? "redis://localhost:6379");
  u.pathname = "/6"; // playwright.config.ts: the API's REDIS_URL is DB 6
  return u.toString();
}
async function forgetUsedCodes(email: string) {
  const [u] = await sql<{ id: string }>("SELECT id FROM users WHERE email = $1", [email]);
  if (!u) return;
  const r = new Redis(e2eRedisUrl());
  try {
    const keys = await r.keys(`mfa:used:${u.id}:*`);
    if (keys.length) await r.del(...keys);
  } finally {
    r.disconnect();
  }
}

async function adminPage(browser: Browser, ownerEmail: string): Promise<Page> {
  await sql("UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE email = $1) WHERE email = $2", [ownerEmail, ADMIN]);
  await sql("UPDATE users SET totp_secret_enc = $1 WHERE email = $2 AND totp_secret_enc IS NULL", [seal(TEST_TOTP_SECRET), ADMIN]);
  const p = await browser.newPage({ locale: "en-GB" });
  await p.emulateMedia({ reducedMotion: "reduce" });
  await forgetUsedCodes(ADMIN);
  await signInWithCode(p, ADMIN, TEST_TOTP_SECRET);
  await forgetUsedCodes(ADMIN);
  await expect(p).toHaveURL(/\/admin\/tenants$/);
  return p;
}

/** From the panel, open the salon and act as its owner; resolves when the dashboard shows the banner. */
async function actAsOwner(admin: Page, tenantId: string, reason: string) {
  await admin.goto(`${WEB}/admin/tenants/${tenantId}`);
  await admin.getByRole("button", { name: "Act as owner" }).click();
  await admin.getByLabel("Why").fill(reason);
  await admin.getByRole("button", { name: "Start" }).click();
  await expect(admin.getByTestId("impersonation-banner")).toBeVisible();
}

test.describe("super-admin edges", () => {
  test("a salon owner typing /admin is sent to the dashboard and no /admin API request is made", async ({ page }) => {
    await registerOwner(page);
    const adminCalls: string[] = [];
    page.on("request", (r) => {
      if (/\/api\/v1\/admin(\/|\?|$)/.test(r.url())) adminCalls.push(r.url());
    });
    for (const path of ["/admin", "/admin/tenants", "/admin/metrics", `/admin/tenants/00000000-0000-4000-8000-000000000000`, "/admin/nope"]) {
      await page.goto(`${WEB}${path}`);
      await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
      await expect(page).not.toHaveURL(/\/admin/);
    }
    // Client-side navigation too (not just a full load).
    await page.evaluate(() => {
      window.history.pushState({}, "", "/admin/audit");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page).not.toHaveURL(/\/admin/);
    await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
    expect(adminCalls).toEqual([]);
    await expect(page.getByText("Super-admin panel")).toHaveCount(0);
  });

  test("the banner names the real admin and the minutes left; Stop returns the admin to their own session", async ({ page, browser }) => {
    const name = `Banner Salon ${Date.now().toString(36)}`;
    const owner = await registerOwner(page, { businessName: name });
    const admin = await adminPage(browser, owner.email);
    await actAsOwner(admin, owner.tenantId, "QA banner check");
    const banner = admin.getByTestId("impersonation-banner");
    await expect(banner).toContainText("You are acting as Owner E2E");
    await expect(banner).toContainText(name);
    await expect(banner).toContainText("Signed in as Platform Admin");
    await expect(banner).toContainText(/1[45] minutes left/);
    // The member's dashboard, not the panel; the announcement banner is hidden while impersonating.
    await expect(admin.locator('main[data-view="dashboard"]')).toBeVisible();
    await expect(admin.getByTestId("announcement-banner")).toHaveCount(0);

    const sid = (await sql<{ id: string }>("SELECT id FROM impersonation_sessions WHERE tenant_id = $1 AND ended_at IS NULL", [owner.tenantId]))[0]!.id;

    await banner.getByRole("button", { name: "Stop" }).click();
    await expect(admin).toHaveURL(new RegExp(`/admin/tenants/${owner.tenantId}$`));
    await expect(admin.getByTestId("impersonation-banner")).toHaveCount(0);
    // The admin's own session: the panel works, and /me says who.
    const me = await admin.evaluate(async () => {
      const r = await fetch("http://localhost:4000/api/v1/auth/refresh", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: "{}" });
      return (await r.json()) as { user: { email: string }; tenant: unknown; impersonation?: unknown };
    });
    expect(me.user.email).toBe(ADMIN);
    expect(me.tenant).toBeNull();
    expect(me.impersonation).toBeUndefined();
    const row = (await sql<{ ended_at: Date | null; end_reason: string | null }>("SELECT ended_at, end_reason FROM impersonation_sessions WHERE id = $1", [sid]))[0]!;
    expect(row.ended_at).not.toBeNull();
    expect(row.end_reason).toBe("stopped");
    // Back in the panel; the member's dashboard isn't reachable as the member any more.
    await admin.goto(`${WEB}/`);
    await expect(admin).toHaveURL(/\/admin/);
    await admin.close();
  });

  test("a reload during an impersonation ends it in that tab; the panel still lists the session as live and can stop it", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const admin = await adminPage(browser, owner.email);
    await actAsOwner(admin, owner.tenantId, "QA reload check");
    await admin.reload();
    await expect(admin.getByTestId("impersonation-banner")).toHaveCount(0);
    // A platform admin with no salon lands in the panel again, as themselves.
    await expect(admin).toHaveURL(/\/admin/);
    await expect(admin.locator('main[data-view="dashboard"]')).toHaveCount(0);
    const live = await sql<{ id: string }>("SELECT id FROM impersonation_sessions WHERE tenant_id = $1 AND ended_at IS NULL AND expires_at > now()", [owner.tenantId]);
    expect(live).toHaveLength(1);
    await admin.goto(`${WEB}/admin/tenants/${owner.tenantId}`);
    const table = admin.getByTestId("admin-impersonations");
    await expect(table).toContainText("Live");
    await table.getByRole("button", { name: "Stop" }).click();
    await expect(table).toContainText("Stopped");
    expect(await sql("SELECT 1 FROM impersonation_sessions WHERE id = $1 AND ended_at IS NOT NULL AND end_reason = 'stopped_by_admin'", [live[0]!.id])).toHaveLength(1);
    await admin.close();
  });

  test("announcement markup and script are shown as text and never run; dismissed stays dismissed after reload; others still see it", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const t = Date.now().toString(36);
    const title = `<img src=x onerror="window.__qa16=1">Notice ${t}`;
    const body = `<script>window.__qa16=2</script><b>bold</b> & <a href="javascript:window.__qa16=3">link</a>`;
    // Created straight in the table (the panel's form is Dev B's own E2E): live from a minute ago.
    await sql("INSERT INTO announcements (title, body, starts_at) VALUES ($1, $2, now() - interval '1 minute')", [title, body]);
    await page.goto(`${WEB}/`);
    const b = page.getByTestId("announcement-banner").filter({ hasText: `Notice ${t}` });
    await expect(b).toBeVisible();
    await expect(b).toContainText(title);
    await expect(b).toContainText(body);
    await expect(b.locator("img, script, b, a")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __qa16?: number }).__qa16)).toBeUndefined();

    await b.getByRole("button", { name: "Close" }).click();
    await expect(b).toHaveCount(0);
    await page.reload();
    await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
    await expect(page.getByTestId("announcement-banner").filter({ hasText: `Notice ${t}` })).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __qa16?: number }).__qa16)).toBeUndefined();

    // Another user (own browser context) still sees it.
    const other = await browser.newContext({ locale: "en-GB" });
    const p2 = await other.newPage();
    await registerOwner(p2);
    await p2.goto(`${WEB}/`);
    await expect(p2.getByTestId("announcement-banner").filter({ hasText: `Notice ${t}` })).toBeVisible();
    await other.close();
    // A live announcement would show in every later test's dashboard: remove it.
    await sql("DELETE FROM announcements WHERE title = $1", [title]);
  });

  test("a very long announcement is shown in full as text and the Close button stays reachable", async ({ page }) => {
    await registerOwner(page);
    const t = Date.now().toString(36);
    const body = `${"Long ".repeat(390)}END${t}`; // < 2000 characters
    await sql("INSERT INTO announcements (title, body, starts_at) VALUES ($1, $2, now() - interval '1 minute')", [`Long ${t}`, body]);
    await page.goto(`${WEB}/`);
    const b = page.getByTestId("announcement-banner").filter({ hasText: `Long ${t}` });
    await expect(b).toContainText(`END${t}`);
    const close = b.getByRole("button", { name: "Close" });
    await expect(close).toBeVisible();
    // The banner doesn't push the page sideways.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await close.click();
    await expect(b).toHaveCount(0);
    await sql("DELETE FROM announcements WHERE title = $1", [`Long ${t}`]);
  });
});
