// Phase 16 (Dev B): acceptance #13 (PLAN.md §13) in the browser: the super-admin finds Salon A, acts as its owner
// (audited, with the banner and a way out), extends its trial (billing's BillingService.extendTrial) and toggles a
// feature flag; the salon's people never reach /admin; a global announcement shows in the dashboard as plain text until
// the user closes it.
import { createCipheriv, randomBytes } from "node:crypto";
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
 * Phase 16 review: a platform admin needs 2FA on. The seeded admin gets a known test TOTP secret, sealed with the E2E
 * API's ENCRYPTION_KEY (playwright.config.ts), unless it already has one; codes are made here as an authenticator would.
 */
const E2E_ENCRYPTION_KEY = Buffer.alloc(32, 11);
const TEST_TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
function seal(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", E2E_ENCRYPTION_KEY, iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}

/** Sign in with password, then the code step (a code already used this window is refused: try the neighbours). */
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

/** The seeded platform admin has no password: give it the new owner's (copied hash; no real credentials). */
async function adminPage(browser: Browser, ownerEmail: string): Promise<Page> {
  await sql("UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE email = $1) WHERE email = $2", [ownerEmail, ADMIN]);
  await sql("UPDATE users SET totp_secret_enc = $1 WHERE email = $2 AND totp_secret_enc IS NULL", [seal(TEST_TOTP_SECRET), ADMIN]);
  const p = await browser.newPage({ locale: "en-GB" });
  await p.emulateMedia({ reducedMotion: "reduce" });
  await signInWithCode(p, ADMIN, TEST_TOTP_SECRET);
  // No salon of its own: straight to the panel.
  await expect(p).toHaveURL(/\/admin\/tenants$/);
  return p;
}

test.describe("super-admin (acceptance #13)", () => {
  test("finds Salon A, acts as its owner (audited), stops, extends its trial and toggles a feature flag", async ({ page, browser }) => {
    const name = `Salon A ${Date.now().toString(36)}`;
    const owner = await registerOwner(page, { businessName: name });
    const admin = await adminPage(browser, owner.email);

    // Find it.
    await admin.getByPlaceholder("Name, address, owner email or phone").fill(name);
    const row = admin.getByTestId("admin-tenants").getByRole("row").filter({ hasText: name });
    await expect(row).toHaveCount(1);
    await row.getByRole("link", { name }).click();
    await expect(admin).toHaveURL(new RegExp(`/admin/tenants/${owner.tenantId}$`));
    await expect(admin.getByRole("heading", { name })).toBeVisible();

    // Toggle a feature flag: on, saved, in the salon's audit trail.
    await admin.getByRole("switch", { name: "Early access" }).click();
    await expect.poll(async () => (await sql<{ f: unknown }>("SELECT feature_flags AS f FROM tenants WHERE id = $1", [owner.tenantId]))[0]!.f).toEqual({ early_access: true });
    expect(await sql("SELECT 1 FROM audit_logs WHERE tenant_id = $1 AND action = 'admin.tenant.flags_changed'", [owner.tenantId])).toHaveLength(1);

    // Act as the owner: a reason is required; the dashboard opens with the banner.
    await admin.getByRole("button", { name: "Act as owner" }).click();
    await admin.getByRole("button", { name: "Start" }).click();
    await expect(admin.getByText("Say why (at least 3 characters)")).toBeVisible();
    await admin.getByLabel("Why").fill("E2E acceptance 13");
    await admin.getByRole("button", { name: "Start" }).click();
    const banner = admin.getByTestId("impersonation-banner");
    await expect(banner).toContainText("You are acting as Owner E2E");
    await expect(banner).toContainText(name);
    await expect(admin.locator('main[data-view="dashboard"]')).toBeVisible();
    const started = await sql<{ user_id: string; impersonator_id: string | null; diff: { reason: string } }>(
      "SELECT user_id, impersonator_id, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'admin.impersonation.started'",
      [owner.tenantId],
    );
    expect(started).toHaveLength(1);
    expect(started[0]!.diff.reason).toBe("E2E acceptance 13");

    // Stop: back in the panel on this salon, as the admin; the session shows as stopped.
    await admin.getByTestId("impersonation-banner").getByRole("button", { name: "Stop" }).click();
    await expect(admin).toHaveURL(new RegExp(`/admin/tenants/${owner.tenantId}$`));
    await expect(admin.getByTestId("admin-impersonations")).toContainText("Stopped");
    expect(await sql("SELECT 1 FROM audit_logs WHERE tenant_id = $1 AND action = 'admin.impersonation.stopped'", [owner.tenantId])).toHaveLength(1);
    await expect(admin.getByTestId("impersonation-banner")).toHaveCount(0);

    // Extend its trial by 7 days: billing does it and records it on the salon with the admin's name.
    const before = (await sql<{ at: Date }>("SELECT trial_ends_at AS at FROM tenants WHERE id = $1", [owner.tenantId]))[0]!.at;
    await admin.getByLabel("Trial days to add").fill("7");
    await admin.getByRole("button", { name: "Extend trial" }).click();
    await expect(admin.getByText("Trial extended")).toBeVisible();
    const after = (await sql<{ at: Date }>("SELECT trial_ends_at AS at FROM tenants WHERE id = $1", [owner.tenantId]))[0]!.at;
    expect(new Date(after).getTime() - new Date(before).getTime()).toBe(7 * 86_400_000);
    const extended = await sql<{ user_id: string }>("SELECT user_id FROM audit_logs WHERE tenant_id = $1 AND action = 'admin.billing.trial_extended'", [owner.tenantId]);
    const adminId = (await sql<{ id: string }>("SELECT id FROM users WHERE email = $1", [ADMIN]))[0]!.id;
    expect(extended.map((r) => r.user_id)).toEqual([adminId]);

    // Toggle it back off.
    await admin.getByRole("switch", { name: "Early access" }).click();
    await expect.poll(async () => (await sql<{ f: unknown }>("SELECT feature_flags AS f FROM tenants WHERE id = $1", [owner.tenantId]))[0]!.f).toEqual({});
    await admin.close();
  });

  test("a platform admin without 2FA is shown how to turn it on; once on, the panel opens", async ({ page }) => {
    const owner = await registerOwner(page);
    await sql("UPDATE users SET is_platform_admin = true WHERE email = $1", [owner.email]);
    await page.goto(`${WEB}/admin/tenants`);
    await expect(page.getByTestId("admin-2fa-required")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Turn on two-factor sign-in" })).toBeVisible();
    await page.getByRole("button", { name: "Set it up" }).click();
    const secret = (await page.getByTestId("admin-2fa-secret").textContent())!.trim();
    expect(secret).toMatch(/^[A-Z2-7]{16,}$/);
    await page.getByLabel("Code").fill(totp(secret));
    await page.getByRole("button", { name: "Turn on and open the panel" }).click();
    await expect(page.getByTestId("admin-tenants")).toBeVisible();
    await sql("UPDATE users SET is_platform_admin = false WHERE email = $1", [owner.email]);
  });

  test("the salon's owner never reaches the panel", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/admin/tenants`);
    await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
    await expect(page).not.toHaveURL(/\/admin/);
    await expect(page.getByRole("menuitem", { name: "Super-admin panel" })).toHaveCount(0);
  });

  test("an announcement shows as plain text until the user closes it", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const admin = await adminPage(browser, owner.email);
    const title = `Maintenance ${Date.now().toString(36)}`;
    await admin.getByRole("link", { name: "Announcements" }).click();
    await admin.getByRole("button", { name: "New announcement" }).click();
    await admin.getByLabel("Title").fill(title);
    await admin.getByLabel("Message").fill("<b>Tonight</b> 22:00 UTC");
    await admin.getByRole("button", { name: "Save" }).click();
    await expect(admin.getByTestId("admin-announcements")).toContainText(title);
    await admin.close();

    await page.goto(`${WEB}/`);
    const b = page.getByTestId("announcement-banner").filter({ hasText: title });
    await expect(b).toContainText("<b>Tonight</b> 22:00 UTC");
    await expect(b.locator("b")).toHaveCount(0);
    await b.getByRole("button", { name: "Close" }).click();
    await expect(b).toHaveCount(0);
    await page.reload();
    await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
    await expect(page.getByTestId("announcement-banner").filter({ hasText: title })).toHaveCount(0);
  });
});
