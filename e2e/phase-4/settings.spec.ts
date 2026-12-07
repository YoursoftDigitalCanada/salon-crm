// Phase 4 end to end: Settings → Business (details, logo upload, brand colour → accent) against the production builds.
import { expect, type Page, test } from "@playwright/test";
import { API, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

// A real 1×1 PNG, so the browser can draw it.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

async function openBusiness(page: Page) {
  await page.goto(`${WEB}/settings/business`);
  await expect(page.getByRole("heading", { name: "Business details" })).toBeVisible();
}

async function mailLink(page: Page, to: string, kind: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const m = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=${kind}`)).json()).data[0];
    if (m) return m.link as string;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no ${kind} mail to ${to}`);
}

test.describe("Settings → Business", () => {
  test("an owner edits the details: bad input is shown on the field, good input saves and survives a reload", async ({ page }) => {
    await registerOwner(page);
    await openBusiness(page);
    const save = page.getByRole("button", { name: "Save changes" });
    await expect(save).toBeDisabled();

    await page.getByLabel("Salon name").fill("Glow Studio Koramangala");
    await page.getByLabel("Phone (with country code)").fill("12345");
    await save.click();
    await expect(page.getByText("Use international format, e.g. +919876543210")).toBeVisible();
    await expect(page.getByText("Saved.")).toHaveCount(0);

    await page.getByLabel("Phone (with country code)").fill("+919812345678");
    await page.getByLabel("City").fill("Bengaluru");
    await save.click();
    await expect(page.getByText("Saved.")).toBeVisible();
    await expect(save).toBeDisabled();

    await page.reload();
    await expect(page.getByLabel("Salon name")).toHaveValue("Glow Studio Koramangala");
    await expect(page.getByLabel("Phone (with country code)")).toHaveValue("+919812345678");
    await expect(page.getByLabel("City")).toHaveValue("Bengaluru");

    // Reset throws away unsaved edits.
    await page.getByLabel("City").fill("Mysuru");
    await page.getByRole("button", { name: "Reset" }).click();
    await expect(page.getByLabel("City")).toHaveValue("Bengaluru");
  });

  test("logo: upload shows it, wrong type, too big and a disguised file are refused, remove clears it", async ({ page }) => {
    await registerOwner(page);
    await openBusiness(page);
    await expect(page.getByText("No logo yet")).toBeVisible();
    const input = page.getByTestId("logo-input");

    await input.setInputFiles({ name: "logo.gif", mimeType: "image/gif", buffer: Buffer.from("GIF89a") });
    await expect(page.getByRole("alert").filter({ hasText: "Use a PNG, JPG or WebP image" })).toBeVisible();
    await input.setInputFiles({ name: "big.png", mimeType: "image/png", buffer: Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]) });
    await expect(page.getByRole("alert").filter({ hasText: "The logo can be at most 2 MB" })).toBeVisible();
    // Says PNG, isn't: only the server can tell, and it does.
    await input.setInputFiles({ name: "fake.png", mimeType: "image/png", buffer: Buffer.from("<html>not an image</html>") });
    await expect(page.getByRole("alert").filter({ hasText: "Use a PNG, JPG or WebP image" })).toBeVisible();

    await input.setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: PNG });
    const img = page.getByRole("img", { name: /logo$/ });
    await expect(img).toBeVisible();
    await expect(img).toHaveAttribute("src", /\/api\/v1\/files\/tenants\/.+\.png$/);
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);
    await expect(page.getByRole("alert")).toHaveCount(0);

    await page.getByRole("button", { name: "Remove" }).click();
    await expect(page.getByText("No logo yet")).toBeVisible();
    await expect(img).toHaveCount(0);
  });

  test("brand colour becomes the accent at once, on every open page of the salon, and can go back to the theme's", async ({ page, context }) => {
    await registerOwner(page);
    const other = await context.newPage();
    await other.goto(`${WEB}/dashboard`);
    await expect(other.locator('main[data-view="dashboard"]')).toBeVisible();
    await openBusiness(page);

    const accent = (p: Page) => p.evaluate(() => ({ accent: document.documentElement.dataset.accent, brand: document.documentElement.style.getPropertyValue("--brand") }));
    await page.getByRole("button", { name: "#14b8a6" }).click();
    await expect(page.getByRole("button", { name: "#14b8a6" })).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => accent(page)).toEqual({ accent: "brand", brand: "#14b8a6" });
    // The other page hears about it over the socket.
    await expect.poll(() => accent(other), { timeout: 10_000 }).toEqual({ accent: "brand", brand: "#14b8a6" });

    await page.getByRole("button", { name: "Theme default" }).click();
    await expect.poll(() => accent(page)).toEqual({ accent: "violet", brand: "" });
    await other.close();
  });

  test("staff see the details but can't change them", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const staffEmail = uniqueEmail("staff");
    const auth = { authorization: `Bearer ${owner.token}`, origin: WEB };
    expect((await page.request.post(`${API}/invitations`, { headers: auth, data: { email: staffEmail, role: "staff" } })).status()).toBe(201);
    const link = await mailLink(page, staffEmail, "invitation");

    const staff = await browser.newPage();
    await staff.emulateMedia({ reducedMotion: "reduce" });
    await staff.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
    await staff.getByLabel("Your name").fill("Sam Staff");
    await staff.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await staff.getByRole("button", { name: "Accept and join" }).click();
    await expect(staff.locator('main[data-view="dashboard"]')).toBeVisible();

    await openBusiness(staff);
    await expect(staff.getByText("Only owners and managers can change these settings.")).toBeVisible();
    await expect(staff.getByLabel("Salon name")).toHaveValue("E2E Salon");
    await expect(staff.getByLabel("Salon name")).toBeDisabled();
    await expect(staff.getByRole("button", { name: "Save changes" })).toHaveCount(0);
    await expect(staff.getByRole("button", { name: "Upload logo" })).toHaveCount(0);
    await expect(staff.getByRole("button", { name: "#14b8a6" })).toBeDisabled();
    await staff.close();
  });
});

test.describe("Settings → Branches & hours", () => {
  const openBranches = async (page: Page) => {
    await page.goto(`${WEB}/settings/branches`);
    await expect(page.getByRole("heading", { name: "Branches", exact: true })).toBeVisible();
  };
  /** A date n days from today, as the date input wants it. */
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

  test("add a branch (it starts with the main branch's hours), make it main, and the old main can then be removed", async ({ page }) => {
    await registerOwner(page);
    await openBranches(page);
    const tabs = page.getByRole("tablist", { name: "Branches" }).getByRole("tab");
    await expect(tabs).toHaveCount(1);
    // The main branch is always open and can't be removed.
    await expect(page.getByLabel("Open for bookings")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Remove branch" })).toHaveCount(0);
    const mainMonday = await page.getByLabel("Monday: Opens").inputValue();

    await page.getByRole("button", { name: "Add branch" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Add branch" }).click();
    await expect(dialog.getByText("Required")).toBeVisible();
    await dialog.getByLabel("Branch name").fill("Indiranagar");
    await dialog.getByLabel("City").fill("Bengaluru");
    await dialog.getByRole("button", { name: "Add branch" }).click();
    await expect(dialog).toHaveCount(0);

    await expect(tabs).toHaveCount(2);
    await expect(page.getByRole("tab", { name: /Indiranagar/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByLabel("Monday: Opens")).toHaveValue(mainMonday);

    await page.getByRole("button", { name: "Make main branch" }).click();
    await expect(page.getByRole("tab", { name: /Indiranagar/ }).getByText("Main")).toBeVisible();
    await page.getByRole("tab", { name: /E2E Salon/ }).click();
    await page.getByRole("button", { name: "Remove branch" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove branch" }).click();
    await expect(tabs).toHaveCount(1);
    await expect(page.getByRole("tab", { name: /Indiranagar/ })).toHaveAttribute("aria-selected", "true");
  });

  test("hours: wrong times and a break outside opening hours are caught; a good week saves and survives a reload", async ({ page }) => {
    await registerOwner(page);
    await openBranches(page);
    const save = page.getByRole("button", { name: "Save hours" });
    await expect(save).toBeDisabled();

    const monday = page.locator('.ob-day[data-weekday="1"]');
    if (!(await page.getByLabel("Monday: Open", { exact: true }).isChecked())) await page.getByLabel("Monday: Open", { exact: true }).check();
    await page.getByLabel("Monday: Opens").fill("18:00");
    await page.getByLabel("Monday: Closes").fill("09:00");
    await save.click();
    await expect(monday.getByText("Must be after opening")).toBeVisible();

    await page.getByLabel("Monday: Opens").fill("09:00");
    await page.getByLabel("Monday: Closes").fill("18:00");
    await monday.getByRole("button", { name: "Add a break" }).click();
    await page.getByLabel("Monday: Break Opens").fill("19:00");
    await page.getByLabel("Monday: Break Closes").fill("19:30");
    await save.click();
    await expect(monday.getByText("The break must be inside opening hours")).toBeVisible();

    await page.getByLabel("Monday: Break Opens").fill("13:00");
    await page.getByLabel("Monday: Break Closes").fill("13:30");
    await page.getByLabel("Sunday: Open", { exact: true }).uncheck();
    await save.click();
    await expect(page.getByText("Saved.")).toBeVisible();

    await page.reload();
    await expect(page.getByLabel("Monday: Opens")).toHaveValue("09:00");
    await expect(page.getByLabel("Monday: Break Opens")).toHaveValue("13:00");
    await expect(page.getByLabel("Sunday: Open", { exact: true })).not.toBeChecked();
  });

  test("closures: a single day, a range that ends before it starts is refused, salon-wide closures show on every branch, remove", async ({ page }) => {
    const owner = await registerOwner(page);
    // A second branch, so "close every branch" is offered.
    await page.request.post(`${API}/branches`, { headers: { authorization: `Bearer ${owner.token}`, origin: WEB }, data: { name: "Whitefield", timezone: "Asia/Kolkata" } });
    await openBranches(page);
    const closures = page.getByRole("list", { name: "Holidays & closures" });
    await expect(page.getByText("No upcoming closures.")).toBeVisible();

    await page.getByLabel("First day").fill(day(10));
    await page.getByLabel("Last day").fill(day(9));
    await page.getByRole("button", { name: "Add closure" }).click();
    await expect(page.getByText("Ends before it starts")).toBeVisible();

    await page.getByLabel("Last day").fill("");
    await page.getByLabel("Reason (optional)").fill("Staff training");
    await page.getByRole("button", { name: "Add closure" }).click();
    await expect(closures.getByText(/Staff training · E2E Salon/)).toBeVisible();

    await page.getByLabel("First day").fill(day(20));
    await page.getByLabel("Last day").fill(day(22));
    await page.getByLabel("Reason (optional)").fill("Diwali");
    await page.getByLabel("Close every branch on these days").check();
    await page.getByRole("button", { name: "Add closure" }).click();
    await expect(closures.getByText(/Diwali · All branches/)).toBeVisible();

    // The other branch sees the salon-wide closure, not the first branch's own.
    await page.getByRole("tab", { name: /Whitefield/ }).click();
    await expect(closures.getByText(/Diwali · All branches/)).toBeVisible();
    await expect(closures.getByText(/Staff training/)).toHaveCount(0);

    await closures.getByRole("button", { name: /Remove closure/ }).click();
    await expect(page.getByText("No upcoming closures.")).toBeVisible();
  });

  test("staff see branches, hours and closures but can't change anything", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const staffEmail = uniqueEmail("staff");
    const auth = { authorization: `Bearer ${owner.token}`, origin: WEB };
    expect((await page.request.post(`${API}/invitations`, { headers: auth, data: { email: staffEmail, role: "staff" } })).status()).toBe(201);
    const link = await mailLink(page, staffEmail, "invitation");
    const staff = await browser.newPage();
    await staff.emulateMedia({ reducedMotion: "reduce" });
    await staff.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
    await staff.getByLabel("Your name").fill("Sam Staff");
    await staff.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await staff.getByRole("button", { name: "Accept and join" }).click();
    await expect(staff.locator('main[data-view="dashboard"]')).toBeVisible();

    await openBranches(staff);
    await expect(staff.getByText("Only owners and managers can change these settings.")).toBeVisible();
    await expect(staff.getByRole("button", { name: "Add branch" })).toHaveCount(0);
    await expect(staff.getByLabel("Branch name")).toBeDisabled();
    await expect(staff.getByLabel("Monday: Open", { exact: true })).toBeDisabled();
    await expect(staff.getByRole("button", { name: "Save hours" })).toHaveCount(0);
    await expect(staff.getByRole("button", { name: "Add closure" })).toHaveCount(0);
    await staff.close();
  });
});
