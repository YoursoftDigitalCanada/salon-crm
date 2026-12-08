// Phase 14 in-app notifications (PLAN.md §2J; the notifier writes one row per member and tells their user room
// "notifications.changed"): the bell lights up live when a teammate DMs you, opening the notice goes to that chat and
// reads it; "Send test" in Settings → Notifications lands in the bell, beside the "Notifications on this device" card;
// a new salon's bell is empty, and says so when the API fails (a 500, intercepted), with a retry that recovers.
import { type Browser, expect, type Page, test } from "@playwright/test";
import { API, type Owner, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";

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

/** A stylist joins by invitation and signs in, in a browser page of their own (as e2e/phase-8/commissions.spec.ts). */
async function stylistJoins(page: Page, browser: Browser, owner: Owner): Promise<Page> {
  const email = uniqueEmail("stylist");
  expect((await page.request.post(`${API}/invitations`, { headers: { authorization: `Bearer ${owner.token}`, origin: WEB }, data: { email, role: "staff" } })).status()).toBe(201);
  const link = await mailLink(page, email);
  const p = await browser.newPage({ locale: "en-GB" });
  await p.emulateMedia({ reducedMotion: "reduce" });
  await p.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
  await p.getByLabel("Your name").fill("Asha");
  await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await p.getByRole("button", { name: "Accept and join" }).click();
  await expect(p.locator('main[data-view="dashboard"]')).toBeVisible();
  return p;
}

/** The top bar's bell (its label carries the unread count). */
const bell = (p: Page) => p.locator("button.ring-bell");

test.describe("notifications", () => {
  test("a DM lights the bell live; the notice opens the chat and is read", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const asha = await stylistJoins(page, browser, owner);
    await page.goto(`${WEB}/`);
    await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
    await expect(page.getByTestId("bell-dot")).toHaveCount(0);

    // Asha DMs the owner, who is on the dashboard: the bell lights up without a reload.
    await asha.goto(`${WEB}/messages`);
    await asha.locator(".ms-online-row").getByRole("button", { name: "Owner" }).click();
    const box = asha.getByLabel("Message Owner E2E", { exact: true });
    await box.fill("Are you in today?");
    await box.press("Enter");
    await expect(page.getByTestId("bell-dot")).toBeVisible();
    await expect(bell(page)).toHaveAttribute("aria-label", "Notifications, 1 unread");

    // The notice says who wrote; opening it goes to the DM and reads it.
    await bell(page).click();
    const notice = page.getByRole("button", { name: /Asha sent you a message/ });
    await expect(notice).toBeVisible();
    await notice.click();
    await expect(page).toHaveURL(/\/messages\/[0-9a-f-]{36}$/);
    await expect(page.locator(".ms-body").getByText("Are you in today?", { exact: true })).toBeVisible();
    await expect(page.getByTestId("bell-dot")).toHaveCount(0);

    // Asha's bell stays dark: the notice was the owner's alone.
    await expect(asha.getByTestId("bell-dot")).toHaveCount(0);
    await asha.close();
  });

  test("Settings → Notifications: the device card, and Send test lands in the bell", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/settings/notifications`);
    await expect(page.getByText("Notifications on this device")).toBeVisible();
    await expect(page.getByTestId("push-note")).toBeVisible();
    await page.getByRole("button", { name: "Send test" }).click();
    await expect(page.getByTestId("bell-dot")).toBeVisible();
    await bell(page).click();
    await expect(page.getByRole("button", { name: /Test notification/ })).toBeVisible();
    await page.getByRole("button", { name: "Mark all read" }).click();
    await expect(page.getByTestId("bell-dot")).toHaveCount(0);
  });

  test("a new salon's bell is empty; when the API fails it says so, and Try again recovers", async ({ page }) => {
    await registerOwner(page);
    let down = true;
    await page.route(/\/api\/v1\/notifications$/, (route) =>
      down
        ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL", message: "QA outage" } }) })
        : route.continue(),
    );
    await page.goto(`${WEB}/`);
    await bell(page).click();
    await expect(page.getByRole("alert").filter({ hasText: "Couldn’t load notifications." })).toBeVisible({ timeout: 15_000 });
    down = false;
    await page.getByRole("alert").getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("You’re all caught up.")).toBeVisible();
  });
});
