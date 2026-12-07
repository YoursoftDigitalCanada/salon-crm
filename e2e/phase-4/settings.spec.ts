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

async function joinAsStaff(page: Page, browser: import("@playwright/test").Browser, ownerToken: string): Promise<Page> {
  const staffEmail = uniqueEmail("staff");
  const auth = { authorization: `Bearer ${ownerToken}`, origin: WEB };
  expect((await page.request.post(`${API}/invitations`, { headers: auth, data: { email: staffEmail, role: "staff" } })).status()).toBe(201);
  const link = await mailLink(page, staffEmail, "invitation");
  const staff = await browser.newPage();
  await staff.emulateMedia({ reducedMotion: "reduce" });
  await staff.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
  await staff.getByLabel("Your name").fill("Sam Staff");
  await staff.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await staff.getByRole("button", { name: "Accept and join" }).click();
  await expect(staff.locator('main[data-view="dashboard"]')).toBeVisible();
  return staff;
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

test.describe("Settings → Booking policy", () => {
  test("bad values are caught on their fields; a good policy saves, survives a reload, and Reset drops unsaved edits", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/settings/booking`);
    await expect(page.getByRole("heading", { name: "Online booking" })).toBeVisible();
    const save = page.getByRole("button", { name: "Save changes" });
    await expect(save).toBeDisabled();

    await page.getByLabel("Time slots every").selectOption("30");
    await page.getByLabel("Book up to (days ahead)").fill("0");
    await page.getByLabel("Booking closes before the start").fill("2");
    await page.getByLabel("Unit").selectOption("h");
    await page.getByLabel("Deposit", { exact: true }).selectOption("percent");
    await page.getByLabel("Percent of the price").fill("150");
    await save.click();
    await expect(page.getByText("At least 1 day")).toBeVisible();
    await expect(page.getByText("Between 0 and 100 %")).toBeVisible();

    await page.getByLabel("Book up to (days ahead)").fill("90");
    await page.getByLabel("Percent of the price").fill("25");
    await page.getByLabel("Confirm bookings automatically").uncheck();
    await page.getByLabel("Booking terms").fill("Please arrive 10 minutes early.");
    await save.click();
    await expect(page.getByText("Saved.")).toBeVisible();

    await page.reload();
    await expect(page.getByLabel("Time slots every")).toHaveValue("30");
    await expect(page.getByLabel("Booking closes before the start")).toHaveValue("2");
    await expect(page.getByLabel("Unit")).toHaveValue("h");
    await expect(page.getByLabel("Percent of the price")).toHaveValue("25.00");
    await expect(page.getByLabel("Confirm bookings automatically")).not.toBeChecked();
    await expect(page.getByLabel("Booking terms")).toHaveValue("Please arrive 10 minutes early.");

    await page.getByLabel("Book up to (days ahead)").fill("10");
    await page.getByRole("button", { name: "Reset" }).click();
    await expect(page.getByLabel("Book up to (days ahead)")).toHaveValue("90");
  });

  test("a fixed deposit needs an amount; full price needs none", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/settings/booking`);
    await page.getByLabel("Deposit", { exact: true }).selectOption("fixed");
    await page.getByLabel(/^Amount/).fill("0");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Set the deposit amount")).toBeVisible();
    await page.getByLabel("Deposit", { exact: true }).selectOption("full");
    await expect(page.getByLabel(/^Amount/)).toHaveCount(0);
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Saved.")).toBeVisible();
  });
});

test.describe("Settings → Tax", () => {
  test("add, refuse bad rates, make default, edit and remove a rate", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/settings/tax`);
    const list = page.getByRole("list", { name: "Tax rates" });
    await expect(page.getByRole("heading", { name: "Tax rates" })).toBeVisible();
    const before = await list.getByRole("listitem").count();
    const add = page.getByRole("form", { name: "Add tax rate" });

    await add.getByLabel("Name").fill("VAT");
    await add.getByLabel("Rate (%)").fill("abc");
    await add.getByRole("button", { name: "Add tax rate" }).click();
    await expect(add.getByText("Up to 4 decimals")).toBeVisible();
    await add.getByLabel("Rate (%)").fill("101");
    await add.getByRole("button", { name: "Add tax rate" }).click();
    await expect(add.getByText("At most 100 %")).toBeVisible();

    await add.getByLabel("Rate (%)").fill("8.875");
    await add.getByLabel("Prices include this tax").uncheck();
    await add.getByRole("button", { name: "Add tax rate" }).click();
    await expect(list.getByText("VAT · 8.875%")).toBeVisible();
    await expect(list.getByRole("listitem")).toHaveCount(before + 1);
    const vat = list.getByRole("listitem").filter({ hasText: "VAT · 8.875%" });
    await expect(vat.getByText("Added on top of prices")).toBeVisible();

    await vat.getByRole("button", { name: "Use for new services" }).click();
    await expect(vat.getByText("Default for services")).toBeVisible();
    // Only one default.
    await expect(list.getByText("Default for services", { exact: true })).toHaveCount(1);

    await vat.getByRole("button", { name: "Edit VAT" }).click();
    const edit = page.getByRole("form", { name: "Edit VAT" });
    await edit.getByLabel("Name").fill("Sales tax");
    await edit.getByRole("button", { name: "Save changes" }).click();
    await expect(list.getByText("Sales tax · 8.875%")).toBeVisible();

    await list.getByRole("button", { name: "Remove Sales tax" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove rate" }).click();
    await expect(list.getByText("Sales tax")).toHaveCount(0);
    await expect(list.getByRole("listitem")).toHaveCount(before);
  });
});

test.describe("booking policy and tax are read-only for staff", () => {
  test("staff see both but can't change them", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const staff = await joinAsStaff(page, browser, owner.token);
    await staff.goto(`${WEB}/settings/booking`);
    await expect(staff.getByText("Only owners and managers can change these settings.")).toBeVisible();
    await expect(staff.getByLabel("Time slots every")).toBeDisabled();
    await expect(staff.getByRole("button", { name: "Save changes" })).toHaveCount(0);
    await staff.goto(`${WEB}/settings/tax`);
    await expect(staff.getByText("Only owners and managers can change these settings.")).toBeVisible();
    await expect(staff.getByRole("form", { name: "Add tax rate" })).toHaveCount(0);
    await expect(staff.getByRole("button", { name: /^Remove / })).toHaveCount(0);
    await staff.close();
  });
});

test.describe("Settings → Services", () => {
  const openServices = async (page: Page) => {
    await page.goto(`${WEB}/settings/services`);
    await expect(page.getByRole("heading", { name: "Services", exact: true })).toBeVisible();
  };
  const authOf = (token: string) => ({ authorization: `Bearer ${token}`, origin: WEB });

  test("add a service: errors on the fields, then it appears with its time and price; free services have no price", async ({ page }) => {
    await registerOwner(page);
    await openServices(page);
    await page.getByRole("button", { name: "Add service" }).click();
    const form = page.getByRole("form", { name: "Add service" });
    await form.getByLabel("Duration (minutes)").fill("3");
    await form.getByLabel("SAC code (GST)").fill("12345");
    await form.getByRole("button", { name: "Add service" }).click();
    await expect(form.getByText("Required")).toBeVisible();
    await expect(form.getByText("At least 5 minutes")).toBeVisible();
    await expect(form.getByText("6 digits")).toBeVisible();

    await form.getByLabel("Service name").fill("Balayage");
    await form.getByLabel("Duration (minutes)").fill("120");
    await form.getByLabel(/^Price \(/).fill("4500");
    await form.getByLabel("SAC code (GST)").fill("999721");
    await form.getByRole("button", { name: "#ec4899" }).click();
    await form.getByRole("button", { name: "Add service" }).click();
    await expect(form).toHaveCount(0);
    const row = page.getByTestId("service-row").filter({ hasText: "Balayage" });
    await expect(row).toContainText("120 min");
    await expect(row).toContainText("4,500");

    await page.getByRole("button", { name: "Add service" }).click();
    await form.getByLabel("Service name").fill("Consultation");
    await form.getByLabel("Duration (minutes)").fill("15");
    await form.getByLabel("Price", { exact: true }).selectOption("free");
    await expect(form.getByLabel(/^Price \(/)).toHaveCount(0);
    await form.getByRole("button", { name: "Add service" }).click();
    await expect(page.getByTestId("service-row").filter({ hasText: "Consultation" })).toContainText("Free");
  });

  test("edit: a group class, in-salon only, then hidden; remove takes it off the menu", async ({ page }) => {
    const owner = await registerOwner(page);
    await page.request.post(`${API}/services`, { headers: authOf(owner.token), data: { name: "Yoga for hair", durationMin: 60, price: "500" } });
    await openServices(page);
    const row = page.getByTestId("service-row").filter({ hasText: "Yoga for hair" });
    await row.getByRole("button", { name: "Edit Yoga for hair" }).click();
    const form = page.getByRole("form", { name: "Edit Yoga for hair" });
    await form.getByLabel("Clients per slot").fill("4");
    await form.getByLabel("Clients can book it online").uncheck();
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(row.getByText("Group of 4")).toBeVisible();
    await expect(row.getByText("In salon only")).toBeVisible();

    await row.getByRole("button", { name: "Edit Yoga for hair" }).click();
    await form.getByLabel("On the menu").uncheck();
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(row.getByText("Hidden")).toBeVisible();

    await row.getByRole("button", { name: "Remove Yoga for hair" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove service" }).click();
    await expect(row).toHaveCount(0);
  });

  test("reorder within a category survives a reload", async ({ page }) => {
    const owner = await registerOwner(page);
    const auth = authOf(owner.token);
    const cat = await (await page.request.post(`${API}/service-categories`, { headers: auth, data: { name: "Colour lab" } })).json();
    for (const name of ["Root touch-up", "Global colour", "Highlights"]) await page.request.post(`${API}/services`, { headers: auth, data: { name, durationMin: 60, price: "1000", categoryId: cat.id } });
    await openServices(page);
    const group = page.getByRole("region", { name: "Colour lab" });
    const names = () => group.getByTestId("service-row").locator("strong").allTextContents();
    await expect.poll(names).toEqual(["Root touch-up", "Global colour", "Highlights"]);
    await expect(group.getByRole("button", { name: "Move Root touch-up up" })).toBeDisabled();
    await group.getByRole("button", { name: "Move Highlights up" }).click();
    await expect.poll(names).toEqual(["Root touch-up", "Highlights", "Global colour"]);
    await page.reload();
    await expect.poll(names).toEqual(["Root touch-up", "Highlights", "Global colour"]);
  });

  test("categories: duplicate names refused ignoring case, rename, remove keeps the services", async ({ page }) => {
    const owner = await registerOwner(page);
    const auth = authOf(owner.token);
    const cat = await (await page.request.post(`${API}/service-categories`, { headers: auth, data: { name: "Bridal" } })).json();
    await page.request.post(`${API}/services`, { headers: auth, data: { name: "Bridal makeup", durationMin: 120, price: "15000", categoryId: cat.id } });
    await openServices(page);
    const add = page.getByRole("form", { name: "New category" });
    await add.getByLabel("New category").fill("bridal");
    await add.getByRole("button", { name: "Add" }).click();
    await expect(add.getByText("A category with this name already exists")).toBeVisible();

    const cats = page.getByRole("list", { name: "Categories" });
    await cats.getByRole("button", { name: "Rename Bridal" }).click();
    const rename = page.getByRole("form", { name: "Rename Bridal" });
    await rename.getByLabel("Rename Bridal").fill("Bridal & party");
    await rename.getByRole("button", { name: "Save changes" }).click();
    await expect(cats.getByText("Bridal & party")).toBeVisible();
    await expect(cats.getByText("1 service")).toBeVisible();

    await cats.getByRole("button", { name: "Remove Bridal & party" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove category" }).click();
    await expect(cats.getByText("Bridal & party")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "No category" }).getByText("Bridal makeup")).toBeVisible();
  });

  test("rooms & equipment: add one for a branch, a service needs it, remove it", async ({ page }) => {
    const owner = await registerOwner(page);
    await page.request.post(`${API}/services`, { headers: authOf(owner.token), data: { name: "Hydrafacial", durationMin: 60, price: "3000" } });
    await openServices(page);
    await page.getByRole("button", { name: "Add resource" }).click();
    const form = page.getByRole("form", { name: "Add resource" });
    await form.getByRole("button", { name: "Add resource" }).click();
    await expect(form.getByText("Required")).toBeVisible();
    await form.getByLabel("Name").fill("Facial room 1");
    await form.getByLabel("Type (optional)").fill("Room");
    await form.getByLabel("Branch").selectOption({ label: "E2E Salon" });
    await form.getByRole("button", { name: "Add resource" }).click();
    const rooms = page.getByRole("list", { name: "Rooms & equipment" });
    await expect(rooms.getByText("Room · E2E Salon")).toBeVisible();

    await page.getByRole("button", { name: "Edit Hydrafacial" }).click();
    const svc = page.getByRole("form", { name: "Edit Hydrafacial" });
    await svc.getByLabel("Facial room 1").check();
    await svc.getByRole("button", { name: "Save changes" }).click();
    await expect(svc).toHaveCount(0);
    await page.getByRole("button", { name: "Edit Hydrafacial" }).click();
    await expect(svc.getByLabel("Facial room 1")).toBeChecked();
    await svc.getByRole("button", { name: "Cancel" }).click();

    await rooms.getByRole("button", { name: "Remove Facial room 1" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove resource" }).click();
    await expect(page.getByText("No rooms or equipment yet.")).toBeVisible();
  });

  test("staff see the menu but can't change it", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    await page.request.post(`${API}/services`, { headers: authOf(owner.token), data: { name: "Haircut", durationMin: 30, price: "400" } });
    const staff = await joinAsStaff(page, browser, owner.token);
    await staff.goto(`${WEB}/settings/services`);
    await expect(staff.getByText("Only owners and managers can change these settings.")).toBeVisible();
    await expect(staff.getByTestId("service-row").filter({ hasText: "Haircut" })).toBeVisible();
    for (const name of ["Add service", "Add resource", "Edit Haircut", "Remove Haircut"]) await expect(staff.getByRole("button", { name })).toHaveCount(0);
    await expect(staff.getByRole("form", { name: "New category" })).toHaveCount(0);
    await staff.close();
  });
});

test.describe("Settings → Staff", () => {
  const openStaff = async (page: Page) => {
    await page.goto(`${WEB}/settings/staff`);
    await expect(page.getByRole("heading", { name: "Staff", exact: true })).toBeVisible();
  };
  const authOf = (token: string) => ({ authorization: `Bearer ${token}`, origin: WEB });
  const addStaff = async (page: Page, token: string, data: Record<string, unknown>) => {
    const r = await page.request.post(`${API}/staff`, { headers: authOf(token), data });
    expect(r.status()).toBe(201);
    return (await r.json()) as { id: string };
  };

  test("add a person: errors on the fields, then they appear with title and branch; edits survive reopen and reload", async ({ page }) => {
    await registerOwner(page);
    await openStaff(page);
    await expect(page.getByText("No staff yet. Add the people clients can book.")).toBeVisible();
    await page.getByRole("button", { name: "Add staff" }).click();
    const form = page.getByRole("form", { name: "Add staff" });
    await form.getByLabel("Phone (optional)").fill("98765");
    await form.getByLabel("Service commission %").fill("150");
    await form.getByRole("button", { name: "Add staff" }).click();
    await expect(form.getByText("Required")).toBeVisible();
    await expect(form.getByText("Use international format, e.g. +919876543210")).toBeVisible();
    await expect(form.getByText("At most 100 %")).toBeVisible();

    await form.getByLabel("Name").fill("Priya Sharma");
    await form.getByLabel("Job title (optional)").fill("Senior stylist");
    await form.getByLabel("Phone (optional)").fill("+919812345678");
    await form.getByLabel("Service commission %").fill("12.5");
    await form.getByLabel("Works at").selectOption({ label: "E2E Salon" });
    await form.getByRole("button", { name: "Add staff" }).click();
    await expect(form).toHaveCount(0);
    const row = page.getByTestId("staff-row").filter({ hasText: "Priya Sharma" });
    await expect(row.getByText("Senior stylist · E2E Salon")).toBeVisible();

    await page.getByRole("button", { name: "Edit Priya Sharma" }).click();
    const edit = page.getByRole("form", { name: "Edit Priya Sharma" });
    await expect(edit.getByLabel("Service commission %")).toHaveValue("12.5");
    await edit.getByLabel("Clients can book them").uncheck();
    await edit.getByRole("button", { name: "Save changes" }).click();
    await expect(edit).toHaveCount(0);
    await expect(row.getByText("Not bookable")).toBeVisible();
    await page.getByRole("button", { name: "Edit Priya Sharma" }).click();
    await expect(edit.getByLabel("Clients can book them")).not.toBeChecked();
    await edit.getByRole("button", { name: "Cancel" }).click();

    await page.reload();
    await expect(row.getByText("Not bookable")).toBeVisible();
    await expect(row.getByText("Senior stylist · E2E Salon")).toBeVisible();
  });

  test("weekly shifts: overlaps and a break outside the shift are caught; a split shift saves and survives a reload", async ({ page }) => {
    const owner = await registerOwner(page);
    await addStaff(page, owner.token, { name: "Ravi" });
    await openStaff(page);
    await page.getByRole("button", { name: "Working hours for Ravi" }).click();
    const form = page.getByRole("form", { name: "Working hours for Ravi" });
    await expect(form.getByText("No shifts yet")).toBeVisible();
    await form.getByRole("button", { name: "Add shift" }).click();
    await form.getByRole("button", { name: "Add shift" }).click();
    // The second row starts on the next day; put both on Monday, overlapping.
    await form.getByLabel("Shift 2 day").selectOption({ label: "Monday" });
    await form.getByLabel("Shift 1 starts").fill("10:00");
    await form.getByLabel("Shift 1 ends").fill("14:00");
    await form.getByLabel("Shift 2 starts").fill("13:00");
    await form.getByLabel("Shift 2 ends").fill("20:00");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form.getByText("Overlaps another shift that day")).toBeVisible();

    await form.getByLabel("Shift 2 starts").fill("16:00");
    await form.getByLabel("Shift 2 break from").fill("21:00");
    await form.getByLabel("Shift 2 break until").fill("21:30");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form.getByText("The break must sit inside the shift")).toBeVisible();
    await expect(form.getByText("Overlaps another shift that day")).toHaveCount(0);

    await form.getByLabel("Shift 2 break from").fill("18:00");
    await form.getByLabel("Shift 2 break until").fill("18:30");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form).toHaveCount(0);

    await page.reload();
    await page.getByRole("button", { name: "Working hours for Ravi" }).click();
    await expect(form.getByTestId("shift-row")).toHaveCount(2);
    await expect(form.getByLabel("Shift 2 day")).toHaveValue("1");
    await expect(form.getByLabel("Shift 2 starts")).toHaveValue("16:00");
    await expect(form.getByLabel("Shift 2 break from")).toHaveValue("18:00");
    // Removing a row and saving drops it.
    await form.getByRole("button", { name: "Remove shift 1" }).click();
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form).toHaveCount(0);
    await page.getByRole("button", { name: "Working hours for Ravi" }).click();
    await expect(form.getByTestId("shift-row")).toHaveCount(1);
    await expect(form.getByLabel("Shift 1 starts")).toHaveValue("16:00");
  });

  test("services they do: own price and length, a too-short length is refused, and what was saved shows on reopen", async ({ page }) => {
    const owner = await registerOwner(page);
    for (const s of [{ name: "Haircut", durationMin: 30, price: "400" }, { name: "Hair colour", durationMin: 90, price: "2500" }])
      expect((await page.request.post(`${API}/services`, { headers: authOf(owner.token), data: s })).status()).toBe(201);
    await addStaff(page, owner.token, { name: "Meera" });
    await openStaff(page);
    await page.getByRole("button", { name: "Services Meera does" }).click();
    const form = page.getByRole("form", { name: "Services Meera does" });
    await form.getByRole("checkbox", { name: /Haircut/ }).check();
    await form.getByLabel("Their price for Haircut").fill("650");
    await form.getByLabel("Their minutes for Haircut").fill("3");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form.getByText("At least 5 minutes")).toBeVisible();
    await form.getByLabel("Their minutes for Haircut").fill("45");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form).toHaveCount(0);

    await page.getByRole("button", { name: "Services Meera does" }).click();
    await expect(form.getByRole("checkbox", { name: /Haircut/ })).toBeChecked();
    await expect(form.getByRole("checkbox", { name: /Hair colour/ })).not.toBeChecked();
    await expect(form.getByLabel("Their price for Haircut")).toHaveValue("650");
    await expect(form.getByLabel("Their minutes for Haircut")).toHaveValue("45");
    // Tick all adds the rest with the menu's price and length; clearing them all saves an empty list.
    await form.getByRole("button", { name: "Tick all" }).click();
    await expect(form.getByRole("checkbox", { name: /Hair colour/ })).toBeChecked();
    await expect(form.getByLabel("Their price for Haircut")).toHaveValue("650");
    await form.getByRole("button", { name: "Clear" }).click();
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form).toHaveCount(0);
    await page.getByRole("button", { name: "Services Meera does" }).click();
    await expect(form.getByRole("checkbox", { name: /Haircut/ })).not.toBeChecked();
  });

  test("time off: an end before the start is refused; added time off is listed in salon time and can be removed", async ({ page }) => {
    const owner = await registerOwner(page);
    await addStaff(page, owner.token, { name: "Arjun" });
    await openStaff(page);
    await page.getByRole("button", { name: "Time off for Arjun" }).click();
    const dialog = page.getByRole("dialog", { name: "Time off for Arjun" });
    await expect(dialog.getByText("No time off coming up.")).toBeVisible();
    const form = dialog.getByRole("form", { name: "Add time off" });
    await form.getByRole("button", { name: "Add time off" }).click();
    await expect(form.getByText("Pick a date and time")).toHaveCount(2);

    await form.getByLabel("Starts").fill("2030-01-10T09:00");
    await form.getByLabel("Ends").fill("2030-01-09T18:00");
    await form.getByRole("button", { name: "Add time off" }).click();
    await expect(form.getByText("Ends before it starts")).toBeVisible();

    await form.getByLabel("Ends").fill("2030-01-12T18:00");
    await form.getByLabel("Reason (optional)").fill("Family wedding");
    await form.getByRole("button", { name: "Add time off" }).click();
    const row = dialog.getByTestId("time-off-row");
    // Typed in salon time, listed in salon time: the same wall clock comes back whatever the zone.
    await expect(row).toContainText("Jan 10, 2030, 9:00");
    await expect(row).toContainText("Jan 12, 2030, 6:00");
    await expect(row).toContainText("Family wedding");
    await expect(form.getByLabel("Starts")).toHaveValue("");

    await dialog.getByRole("button", { name: /Remove time off/ }).click();
    await dialog.getByRole("button", { name: "Keep" }).click();
    await expect(row).toHaveCount(1);
    await dialog.getByRole("button", { name: /Remove time off/ }).click();
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(dialog.getByText("No time off coming up.")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Time off for Arjun" }).click();
    await expect(dialog.getByText("No time off coming up.")).toBeVisible();
  });

  test("a login links to one profile only; removing the profile frees it", async ({ page }) => {
    const owner = await registerOwner(page);
    await addStaff(page, owner.token, { name: "Owner chair" });
    await addStaff(page, owner.token, { name: "Second chair" });
    await openStaff(page);
    const owners = { label: `Owner E2E · ${owner.email}` };
    await page.getByRole("button", { name: "Edit Owner chair" }).click();
    const first = page.getByRole("form", { name: "Edit Owner chair" });
    await first.getByLabel("Their login").selectOption(owners);
    await first.getByRole("button", { name: "Save changes" }).click();
    await expect(first).toHaveCount(0);
    await expect(page.getByTestId("staff-row").filter({ hasText: "Owner chair" }).getByText("Can sign in")).toBeVisible();

    await page.getByRole("button", { name: "Edit Second chair" }).click();
    const second = page.getByRole("form", { name: "Edit Second chair" });
    await second.getByLabel("Their login").selectOption(owners);
    await second.getByRole("button", { name: "Save changes" }).click();
    await expect(second.getByText("Already linked to another staff profile")).toBeVisible();
    await second.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("button", { name: "Remove Owner chair" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove staff" }).click();
    await expect(page.getByTestId("staff-row").filter({ hasText: "Owner chair" })).toHaveCount(0);
    await page.getByRole("button", { name: "Edit Second chair" }).click();
    await second.getByLabel("Their login").selectOption(owners);
    await second.getByRole("button", { name: "Save changes" }).click();
    await expect(second).toHaveCount(0);
    await expect(page.getByTestId("staff-row").filter({ hasText: "Second chair" }).getByText("Can sign in")).toBeVisible();
  });

  test("staff see the team but can't change it", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    await addStaff(page, owner.token, { name: "Kavya", title: "Nail artist" });
    const staff = await joinAsStaff(page, browser, owner.token);
    await staff.goto(`${WEB}/settings/staff`);
    await expect(staff.getByText("Only owners and managers can change these settings.")).toBeVisible();
    await expect(staff.getByTestId("staff-row").filter({ hasText: "Kavya" })).toContainText("Nail artist");
    for (const name of ["Add staff", "Edit Kavya", "Working hours for Kavya", "Services Kavya does", "Time off for Kavya", "Remove Kavya"])
      await expect(staff.getByRole("button", { name })).toHaveCount(0);
    await staff.close();
  });
});
