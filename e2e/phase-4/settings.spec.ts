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
