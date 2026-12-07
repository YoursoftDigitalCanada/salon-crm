// Phase 3 end to end: the web app behind sign-in. Auth pages, salon and setup-wizard gates, the wizard itself,
// permission-aware navigation, languages, deep links and live session end, against the production builds.
import { expect, type Page, test } from "@playwright/test";
import { totp } from "../../apps/api/src/common/totp";
import { API, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const dashboard = (page: Page, view = "dashboard") => expect(page.locator(`main[data-view="${view}"]`)).toBeVisible();

async function mailLink(page: Page, to: string, kind: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const r = await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=${kind}`);
    const m = (await r.json()).data[0];
    if (m) return m.link as string;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error(`no ${kind} mail to ${to}`);
}

async function signIn(page: Page, email: string, password = PASSWORD) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test.describe("signed out", () => {
  test("a deep link sends you to sign in, then back to that page", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const fresh = await browser.newPage();
    await fresh.goto(`${WEB}/contacts`);
    await expect(fresh).toHaveURL(`${WEB}/login?returnTo=%2Fcontacts`);
    // A first visit isn't told that a session "ended".
    await expect(fresh.getByText("Your session ended")).toHaveCount(0);
    await signIn(fresh, owner.email);
    await dashboard(fresh, "contacts");
    await expect(fresh).toHaveURL(`${WEB}/contacts`);
    await fresh.close();
  });

  test("returnTo can't send you to another site", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const fresh = await browser.newPage();
    await fresh.goto(`${WEB}/login?returnTo=${encodeURIComponent("//evil.example/x")}`);
    await signIn(fresh, owner.email);
    await dashboard(fresh);
    expect(new URL(fresh.url()).origin).toBe(WEB);
    await fresh.close();
  });

  test("wrong password shows an error and keeps you on the sign-in page", async ({ page }) => {
    const owner = await registerOwner(page, { onboard: false });
    await page.context().clearCookies();
    await page.goto(`${WEB}/login`);
    await signIn(page, owner.email, "not the password");
    await expect(page.getByRole("alert")).toHaveText("Email or password is incorrect");
    await expect(page).toHaveURL(/\/login/);
  });

  test("two-step sign-in: a wrong code is refused, the right one lets you in", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const auth = { authorization: `Bearer ${owner.token}`, origin: WEB };
    const setup = await (await page.request.post(`${API}/auth/2fa/setup`, { headers: auth })).json();
    const now = Math.floor(Date.now() / 30_000);
    expect((await page.request.post(`${API}/auth/2fa/enable`, { headers: auth, data: { code: totp(setup.secret, now * 30_000) } })).status()).toBe(204);

    const fresh = await browser.newPage();
    await fresh.goto(`${WEB}/login`);
    await signIn(fresh, owner.email);
    await expect(fresh.getByRole("heading", { name: "Two-step verification" })).toBeVisible();
    const verify = fresh.getByRole("button", { name: "Verify" });
    await expect(verify).toBeDisabled();
    await fresh.getByLabel("Code").fill("000000");
    await verify.click();
    await expect(fresh.getByRole("alert")).toContainText("That code didn’t work");
    // The enable call used the current step; the next one is unused and still accepted.
    await fresh.getByLabel("Code").fill(totp(setup.secret, (now + 1) * 30_000));
    await verify.click();
    await dashboard(fresh);
    await fresh.close();
  });

  test("the password can be shown and hidden", async ({ page }) => {
    await page.goto(`${WEB}/login`);
    const pw = page.getByLabel("Password", { exact: true });
    await pw.fill("secret value");
    await expect(pw).toHaveAttribute("type", "password");
    await page.getByRole("button", { name: "Show password" }).click();
    await expect(pw).toHaveAttribute("type", "text");
    await page.getByRole("button", { name: "Hide password" }).click();
    await expect(pw).toHaveAttribute("type", "password");
  });

  test("forgot password always answers the same, so it can't reveal who has an account", async ({ page }) => {
    await page.goto(`${WEB}/login`);
    await page.getByRole("link", { name: "Forgot password?" }).click();
    await expect(page).toHaveURL(`${WEB}/forgot`);
    await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
    await page.getByLabel("Email").fill("nobody-here@e2e.test");
    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(page.getByText("If an account exists for nobody-here@e2e.test")).toBeVisible();
  });

  test("a full password reset through the emailed link", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const other = await browser.newPage();
    await other.goto(`${WEB}/forgot`);
    await other.getByLabel("Email").fill(owner.email);
    await other.getByRole("button", { name: "Send reset link" }).click();
    await expect(other.getByText(`If an account exists for ${owner.email}`)).toBeVisible();
    const link = await mailLink(other, owner.email, "reset_password");
    await other.goto(link);
    await other.getByLabel("New password").fill("brand new password 1");
    await other.getByLabel("Repeat the password").fill("different password 1");
    await other.getByRole("button", { name: "Set password" }).click();
    await expect(other.getByText("The passwords don’t match")).toBeVisible();
    await other.getByLabel("Repeat the password").fill("brand new password 1");
    await other.getByRole("button", { name: "Set password" }).click();
    await expect(other.getByText("Password changed")).toBeVisible();
    await other.getByRole("link", { name: "Sign in" }).click();
    await expect(other.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await signIn(other, owner.email, "brand new password 1");
    await dashboard(other);
    // The same link can't be used twice.
    await other.goto(link);
    await other.getByLabel("New password").fill("another password 22");
    await other.getByLabel("Repeat the password").fill("another password 22");
    await other.getByRole("button", { name: "Set password" }).click();
    await expect(other.getByText("This link is invalid or has expired")).toBeVisible();
    await other.close();
  });

  test("an invitation link that doesn't exist says so", async ({ page }) => {
    await page.goto(`${WEB}/invite?token=not-a-real-token`);
    await expect(page.getByText("This invitation is invalid, used or expired")).toBeVisible();
  });

  test("the language picker translates the page and is remembered", async ({ page }) => {
    await page.goto(`${WEB}/login`);
    await page.getByLabel("Language").selectOption("es");
    await expect(page.locator("html")).toHaveAttribute("lang", "es");
    await expect(page.getByRole("heading", { level: 1 })).not.toHaveText("Welcome back");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "es");
    await expect(page.getByLabel("Idioma")).toBeVisible();
  });
});

test.describe("sign-up and setup", () => {
  test("register checks the form before sending it", async ({ page }) => {
    await page.goto(`${WEB}/register`);
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.getByText("Required").first()).toBeVisible();
    await expect(page).toHaveURL(`${WEB}/register`);
  });

  test("an email that already has an account is refused", async ({ page }) => {
    const owner = await registerOwner(page);
    await page.context().clearCookies();
    await page.goto(`${WEB}/register`);
    await page.getByLabel("Your name").fill("Someone Else");
    await page.getByLabel("Salon name").fill("Another Salon");
    await page.getByLabel("Email").fill(owner.email);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.getByText("An account with this email already exists").first()).toBeVisible();
  });

  test("register, then the five-step wizard, then the dashboard", async ({ page }) => {
    const email = uniqueEmail("wizard");
    await page.goto(`${WEB}/register`);
    await page.getByLabel("Your name").fill("Wizard Owner");
    await page.getByLabel("Salon name").fill("Wizard Salon");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Create account" }).click();

    await expect(page).toHaveURL(`${WEB}/onboarding`);
    await expect(page.getByRole("heading", { name: "Set up Wizard Salon" })).toBeVisible();
    // Until setup is finished, the dashboard sends the owner back to the wizard.
    await page.goto(`${WEB}/contacts`);
    await expect(page).toHaveURL(/\/onboarding/);

    // 1. Business: bad input is caught, good input saves.
    await page.getByLabel("Phone (with country code)").fill("12345");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.locator(".field-error").first()).toBeVisible();
    await page.getByLabel("Phone (with country code)").fill("+919876543210");
    await page.getByLabel("City").fill("Pune");
    await page.getByRole("button", { name: "Continue" }).click();

    // 2. Hours
    await expect(page.getByRole("heading", { name: "When are you open?" })).toBeVisible();
    await page.getByRole("button", { name: "Continue" }).click();

    // 3. Services: the preset list is there and editable.
    await expect(page.getByRole("heading", { name: "Your services and prices" })).toBeVisible();
    await page.getByRole("button", { name: "Continue" }).click();

    // 4. Team can be skipped.
    await expect(page.getByRole("heading", { name: "Invite your team" })).toBeVisible();
    await page.getByRole("button", { name: "Skip for now" }).click();

    // 5. Branding, then the dashboard.
    await expect(page.getByRole("heading", { name: "Make it yours" })).toBeVisible();
    await page.getByRole("button", { name: "Finish setup" }).click();
    await dashboard(page);
    await expect(page).toHaveURL(`${WEB}/`);

    // What was saved is what the API has.
    const token = await page.evaluate(async (api) => {
      const r = await fetch(`${api}/auth/refresh`, { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: "{}" });
      return (await r.json()).accessToken as string;
    }, API);
    const state = await (await page.request.get(`${API}/onboarding`, { headers: { authorization: `Bearer ${token}` } })).json();
    expect(state).toMatchObject({ done: true, business: { name: "Wizard Salon", phone: "+919876543210", city: "Pune" } });
  });

  test("the wizard can't be skipped ahead with ?step=", async ({ page }) => {
    await registerOwner(page, { onboard: false });
    await page.goto(`${WEB}/onboarding?step=branding`);
    await expect(page.getByRole("heading", { name: "Tell us about your salon" })).toBeVisible();
  });
});

test.describe("signed in", () => {
  test("an old #/ link opens the same page on its new address", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/#/tasks`);
    await expect(page).toHaveURL(`${WEB}/tasks`);
    await dashboard(page, "tasks");
  });

  test("an unknown address falls back to the dashboard", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/no-such-page/at/all`);
    await expect(page).toHaveURL(`${WEB}/`);
    await dashboard(page);
  });

  test("sign-in pages send a signed-in person on to the app", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/login`);
    await dashboard(page);
  });

  test("a session ended elsewhere signs this page out right away", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/`);
    await dashboard(page);
    // Sign out through the API from the same browser: the server ends the session and tells the open page.
    expect((await page.request.post(`${API}/auth/logout`, { headers: { origin: WEB } })).status()).toBeLessThan(300);
    await expect(page).toHaveURL(/\/login/);
    await page.goto(`${WEB}/`);
    await expect(page).toHaveURL(/\/login/);
  });

  test("staff only see the pages their role allows", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const staffEmail = uniqueEmail("staff");
    const auth = { authorization: `Bearer ${owner.token}`, origin: WEB };
    expect((await page.request.post(`${API}/invitations`, { headers: auth, data: { email: staffEmail, role: "staff" } })).status()).toBe(201);
    const link = await mailLink(page, staffEmail, "invitation");

    const staff = await browser.newPage();
    await staff.emulateMedia({ reducedMotion: "reduce" });
    await staff.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
    await expect(staff.getByRole("heading", { name: "Join E2E Salon" })).toBeVisible();
    await staff.getByLabel("Your name").fill("Sam Staff");
    await staff.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await staff.getByRole("button", { name: "Accept and join" }).click();
    await dashboard(staff);

    // Owners see Automations and Integrations; staff don't, and the page itself says no.
    await expect(page.goto(`${WEB}/workflows`)).resolves.toBeTruthy();
    await expect(page.getByText("You don’t have access to this page")).toHaveCount(0);
    await staff.goto(`${WEB}/workflows`);
    await expect(staff.getByText("You don’t have access to this page")).toBeVisible();
    await staff.getByRole("link", { name: "Go to the dashboard" }).click();
    await dashboard(staff);
    await staff.close();
  });
});

test.describe("a new salon starts empty", () => {
  const PAGES = ["dashboard", "deals", "contacts", "analytics", "activity", "calendar", "inbox", "tasks", "messages", "workflows", "integrations", "settings"];
  // Names from the dashboard theme's sample data: none of it may reach a real salon.
  const DEMO = ["Lumen Labs", "Planora", "James Carter", "Rachel Lee", "Kestrel", "Juniper", "Ava Thompson", "Mailbridge"];

  test("every page renders without errors, broken numbers or sample data", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`console: ${m.text()}`);
    });
    await registerOwner(page);
    for (const id of PAGES) {
      await page.goto(`${WEB}/${id}`);
      const main = page.locator(`main[data-view="${id}"]`);
      await expect(main).toBeVisible();
      await expect(main).not.toBeEmpty();
      const text = await page.locator("body").innerText();
      expect(text, id).not.toMatch(/\bNaN\b|Infinity|undefined/);
      for (const name of DEMO) expect(text, `${id} shows "${name}"`).not.toContain(name);
    }
    expect(errors).toEqual([]);
  });
});
