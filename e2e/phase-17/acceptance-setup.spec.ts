// PLAN.md §13 final acceptance, scenarios 1 and 2, for a Canadian salon (the Canada launch). Runs through the real web
// app and API with the local stand-ins (captured mail). Scenario 2's full every-endpoint suite is the API's own
// (apps/api/test/isolation.ts and the *isolation* specs); here a browser-side check of the same rule on the main rows.
import { type APIRequestContext, type Browser, expect, type Page, test } from "@playwright/test";
import { API, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";

test.use({ locale: "en-CA", timezoneId: "America/Toronto" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

/** The newest captured mail of a kind to an address (MAIL_TRANSPORT=capture, GET /dev/mail), as e2e/phase-2 reads it. */
async function mailLink(api: APIRequestContext, to: string, kind: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const m = (await (await api.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=${kind}`)).json()).data[0];
    if (m?.link) return m.link as string;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no ${kind} mail to ${to}`);
}

/** The invited person opens the emailed link in their own browser, makes their account and lands on the dashboard. */
async function accept(browser: Browser, link: string, name: string): Promise<Page> {
  const ctx = await browser.newContext({ locale: "en-CA", timezoneId: "America/Toronto" });
  const p = await ctx.newPage();
  await p.goto(link);
  await expect(p.getByRole("heading", { name: "Join Maple Salon" })).toBeVisible();
  await p.getByLabel("Your name").fill(name);
  await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await p.getByRole("button", { name: "Accept and join" }).click();
  await expect(p).toHaveURL(`${WEB}/`);
  await expect(p.locator('main[data-view="dashboard"]')).toBeVisible();
  return p;
}

test.describe("§13.1 sign-up, Salon preset, invites accepted by email", () => {
  test("§13.1 Salon A signs up, onboards with the Salon preset, invites a receptionist and a stylist who accept by email", async ({ page, browser }) => {
    const owner = uniqueEmail("salon-a");
    await page.goto(`${WEB}/register`);
    await page.getByLabel("Your name").fill("Alex Owner");
    await page.getByLabel("Salon name").fill("Maple Salon");
    await page.getByLabel("Type of business").selectOption("salon");
    await page.getByLabel("Email").fill(owner);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page).toHaveURL(`${WEB}/onboarding`);

    // 1. Business: a Canadian salon from a Toronto browser.
    await expect(page.getByLabel("Country", { exact: true })).toHaveValue("CA");
    await expect(page.getByLabel("Currency")).toHaveValue("CAD");
    await page.getByLabel("Phone (with country code)").fill("+14165550100");
    await page.getByLabel("City").fill("Toronto");
    await page.getByRole("button", { name: "Continue" }).click();
    // 2. Hours.
    await expect(page.getByRole("heading", { name: "When are you open?" })).toBeVisible();
    await page.getByRole("button", { name: "Continue" }).click();
    // 3. The Salon preset's services.
    await expect(page.getByRole("heading", { name: "Your services and prices" })).toBeVisible();
    for (const s of ["Haircut", "Blow-dry", "Hair colour", "Facial", "Manicure"]) await expect(page.getByRole("textbox", { name: "Service", exact: true }).and(page.locator(`[value="${s}"]`))).toHaveCount(1);
    await page.getByRole("button", { name: "Continue" }).click();
    // 4. Team: a receptionist and a stylist.
    await expect(page.getByRole("heading", { name: "Invite your team" })).toBeVisible();
    const desk = uniqueEmail("receptionist");
    const stylist = uniqueEmail("stylist");
    for (const [email, role] of [
      [desk, "receptionist"],
      [stylist, "staff"],
    ] as const) {
      await page.getByLabel("Email").fill(email);
      await page.getByLabel("Role").selectOption(role);
      await page.getByRole("button", { name: "Send invite" }).click();
      await expect(page.getByRole("listitem").filter({ hasText: email })).toContainText("Invited");
    }
    await page.getByRole("button", { name: "Continue" }).click();
    // 5. Branding, then the dashboard.
    await expect(page.getByRole("heading", { name: "Make it yours" })).toBeVisible();
    await page.getByRole("button", { name: "Finish setup" }).click();
    await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();

    // Both accept from the emailed links, each in their own browser.
    const deskPage = await accept(browser, await mailLink(page.request, desk, "invitation"), "Rita Reception");
    const stylistPage = await accept(browser, await mailLink(page.request, stylist, "invitation"), "Sam Stylist");

    // The salon's team now has both, with their roles; the preset's modules are on.
    const token = await page.evaluate(async (api) => {
      const r = await fetch(`${api}/auth/refresh`, { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: "{}" });
      return (await r.json()).accessToken as string;
    }, API);
    const members = ((await (await page.request.get(`${API}/members`, { headers: { authorization: `Bearer ${token}`, origin: WEB } })).json()) as { data: { email: string; role: string; status: string; name: string }[] }).data;
    expect(members.find((m) => m.email === desk)).toMatchObject({ role: "receptionist", status: "active", name: "Rita Reception" });
    expect(members.find((m) => m.email === stylist)).toMatchObject({ role: "staff", status: "active", name: "Sam Stylist" });
    expect(members.find((m) => m.email === owner)).toMatchObject({ role: "owner", status: "active" });
    // No invitation is left open.
    const open = ((await (await page.request.get(`${API}/invitations`, { headers: { authorization: `Bearer ${token}`, origin: WEB } })).json()) as { data?: { email: string }[] } | { email: string }[]);
    const pending = JSON.stringify(open);
    expect(pending).not.toContain(desk);
    expect(pending).not.toContain(stylist);
    const onboarding = await (await page.request.get(`${API}/onboarding`, { headers: { authorization: `Bearer ${token}`, origin: WEB } })).json();
    expect(onboarding).toMatchObject({ done: true, business: { name: "Maple Salon", businessType: "salon", country: "CA", currency: "CAD", city: "Toronto" } });

    // What each may see follows the role: the stylist has no Automations; the receptionist works the calendar.
    await stylistPage.goto(`${WEB}/workflows`);
    await expect(stylistPage.getByText("You don’t have access to this page")).toBeVisible();
    await deskPage.goto(`${WEB}/calendar`);
    await expect(deskPage).toHaveURL(/\/calendar/);
    await expect(deskPage.getByText("You don’t have access to this page")).toHaveCount(0);
    await deskPage.context().close();
    await stylistPage.context().close();
  });
});

test.describe("§13.2 Salon B can't read or change Salon A", () => {
  test("§13.2 every Salon A row is 'not found' to Salon B, and B's lists never show A's rows", async ({ page, browser }) => {
    const a = await registerOwner(page, { businessName: "Salon A", timezone: "America/Toronto" });
    const ha = { authorization: `Bearer ${a.token}`, origin: WEB };
    const mk = async (path: string, data: unknown) => {
      const r = await page.request.post(`${API}${path}`, { headers: ha, data });
      expect(r.ok(), `${path}: ${await r.text()}`).toBeTruthy();
      return (await r.json()) as { id: string };
    };
    const service = await mk("/services", { name: "A Cut", durationMin: 30, price: "45" });
    const staff = await mk("/staff", { name: "A Stylist" });
    const client = await mk("/clients", { firstName: "Alice", lastName: "OfSalonA", phone: "+14165550199", email: uniqueEmail("alice") });
    const product = await mk("/inventory/products", { name: "A Shampoo", sellPrice: "20", openingStock: "5" });

    const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const slug = ((await (await page.request.get(`${API}/business`, { headers: ha })).json()) as { slug: string }).slug;
    await page.request.put(`${API}/staff/${staff.id}/services`, { headers: ha, data: { services: [{ serviceId: service.id }] } });
    const slots = (await (await page.request.get(`${API}/public/${slug}/availability?serviceIds=${service.id}&staffId=${staff.id}&date=${day}`, { headers: { origin: "http://localhost:4174" } })).json()) as { slots: { startsAt: string }[] };
    const appt = slots.slots[0] ? await mk("/appointments", { serviceIds: [service.id], staffId: staff.id, startsAt: slots.slots[0].startsAt, clientId: client.id }) : null;
    const snapshot = async () =>
      JSON.stringify(
        await Promise.all(
          [`/clients/${client.id}`, `/services/${service.id}`, `/inventory/products/${product.id}`, ...(appt ? [`/appointments/${appt.id}`] : [])].map(async (u) => {
            const j = (await (await page.request.get(`${API}${u}`, { headers: ha })).json()) as Record<string, unknown>;
            delete j.updatedAt;
            return j;
          }),
        ),
      );
    const before = await snapshot();

    const ctxB = await browser.newContext();
    const pb = await ctxB.newPage();
    const b = await registerOwner(pb, { businessName: "Salon B", timezone: "America/Toronto" });
    const hb = { authorization: `Bearer ${b.token}`, origin: WEB };
    const probes: [string, string, unknown?][] = [
      ["GET", `/clients/${client.id}`],
      ["PATCH", `/clients/${client.id}`, { firstName: "Hacked" }],
      ["DELETE", `/clients/${client.id}`],
      ["GET", `/services/${service.id}`],
      ["PATCH", `/services/${service.id}`, { name: "Hacked" }],
      ["DELETE", `/services/${service.id}`],
      ["GET", `/inventory/products/${product.id}`],
      ["PATCH", `/inventory/products/${product.id}`, { name: "Hacked" }],
      ["DELETE", `/inventory/products/${product.id}`],
    ];
    const leaks: string[] = [];
    for (const [method, url, data] of probes) {
      const r = await pb.request.fetch(`${API}${url}`, { method, headers: hb, data });
      if (r.status() !== 404) leaks.push(`${method} ${url} → ${r.status()}`);
    }
    expect(leaks).toEqual([]);
    // Booking Salon A's stylist into Salon B's calendar is refused too.
    const cross = await pb.request.post(`${API}/appointments`, { headers: hb, data: { serviceIds: [service.id], staffId: staff.id, startsAt: slots.slots[1]?.startsAt ?? new Date(Date.now() + 3 * 86_400_000).toISOString() } });
    expect([400, 404]).toContain(cross.status());
    // …and made nothing, in either salon.
    const calOf = async (p: typeof page, h: Record<string, string>) => {
      const from = `${day}T00:00:00Z`;
      const to = new Date(Date.parse(from) + 2 * 86_400_000).toISOString();
      return ((await (await p.request.get(`${API}/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { headers: h })).json()) as { appointments: unknown[] }).appointments;
    };
    expect(await calOf(pb, hb)).toHaveLength(0);
    expect(await calOf(page, ha)).toHaveLength(appt ? 1 : 0);
    // B's lists and search hold none of A's rows.
    for (const path of ["/clients?search=OfSalonA", "/services", "/staff", "/inventory/products"]) {
      const text = await (await pb.request.get(`${API}${path}`, { headers: hb })).text();
      expect(text, path).not.toContain(client.id);
      expect(text, path).not.toContain(service.id);
      expect(text, path).not.toContain(staff.id);
      expect(text, path).not.toContain(product.id);
    }
    // B's browser on A's client page: not found.
    await pb.goto(`${WEB}/contacts/${client.id}`);
    await expect(pb.getByText(/not found/i).first()).toBeVisible();
    // And nothing changed on A's side.
    expect(appt).not.toBeNull();
    expect(await snapshot()).toBe(before);
    await ctxB.close();
  });
});
