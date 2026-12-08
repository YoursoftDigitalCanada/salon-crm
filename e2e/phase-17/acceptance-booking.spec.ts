// PLAN.md §13 final acceptance, scenarios 3 and 4, for a Canadian salon (Toronto, CAD): the public booking page with a
// 20 % deposit through the payment stand-in (PAYMENTS_MODE=fake signs the real webhook), the WhatsApp confirmation through
// Meta's stand-in (CHANNELS_MODE=fake) and the email through the captured mail; the receptionist's calendar, open in
// her own browser, shows the booking live. Then two clients on the same slot at the same moment.
import { type Browser, expect, type Page, test } from "@playwright/test";
import { sql } from "../support/db";
import { torontoMobile } from "./phones";
import { API, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";

const BOOK = "http://localhost:4174";

/** A Tuesday at least two days ahead (new salons open Monday–Saturday 10:00–20:00), as e2e/phase-7/fixtures.ts. */
function nextTuesday(): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 2);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const DAY = nextTuesday();

test.use({ locale: "en-CA", timezoneId: "America/Toronto" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

interface Salon {
  token: string;
  slug: string;
  cut: string;
  asha: string;
}

async function call<T = { id: string }>(page: Page, token: string, path: string, data?: unknown, method = "post"): Promise<T> {
  const r = await page.request.fetch(`${API}${path}`, { method, headers: { authorization: `Bearer ${token}`, origin: WEB }, data });
  expect(r.ok(), `${path}: ${await r.text()}`).toBeTruthy();
  return (await r.json()) as T;
}

async function canadianSalon(page: Page, name: string): Promise<Salon> {
  const { token } = await registerOwner(page, { businessName: name, timezone: "America/Toronto" });
  const biz = await call<{ slug: string; currency: string; country: string }>(page, token, "/business", undefined, "get");
  expect(biz).toMatchObject({ currency: "CAD", country: "CA" });
  const cut = (await call(page, token, "/services", { name: "Cut", durationMin: 30, price: "50" })).id;
  const asha = (await call(page, token, "/staff", { name: "Asha" })).id;
  const bela = (await call(page, token, "/staff", { name: "Bela" })).id;
  for (const id of [asha, bela]) await call(page, token, `/staff/${id}/services`, { services: [{ serviceId: cut }] }, "put");
  return { token, slug: biz.slug, cut, asha };
}

let n = 0;
/** A Toronto mobile number no other worker (nor run) uses (./phones.ts: the worker's index, then random digits). */
const mobile = torontoMobile;

/** A receptionist invited and signed in, in her own browser. */
async function receptionist(page: Page, browser: Browser, token: string): Promise<Page> {
  const email = uniqueEmail("desk");
  await call(page, token, "/invitations", { email, role: "receptionist" });
  let link = "";
  for (let i = 0; i < 100 && !link; i++) {
    link = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}&kind=invitation`)).json()).data[0]?.link ?? "";
    if (!link) await page.waitForTimeout(50);
  }
  const ctx = await browser.newContext({ locale: "en-CA", timezoneId: "America/Toronto" });
  const desk = await ctx.newPage();
  await desk.emulateMedia({ reducedMotion: "reduce" });
  await desk.goto(link);
  await desk.getByLabel("Your name").fill("Rita Reception");
  await desk.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await desk.getByRole("button", { name: "Accept and join" }).click();
  await expect(desk.locator('main[data-view="dashboard"]')).toBeVisible();
  return desk;
}

/** Service → stylist → day → time → details on the public page. */
async function toDetails(page: Page, s: Salon, time: string, who: { phone: string; email?: string; first?: string }) {
  await page.goto(`${BOOK}/b/${s.slug}`);
  await page.getByTestId("service").filter({ hasText: "Cut" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByTestId("staff").filter({ hasText: "Asha" }).click();
  await page.locator(`[data-day="${DAY}"]`).click();
  await page.getByTestId("slot").filter({ hasText: time }).click();
  await page.getByLabel("First name").fill(who.first ?? "Ann");
  await page.getByLabel("Phone").fill(who.phone);
  if (who.email) await page.getByLabel(/^Email/).fill(who.email);
}

test.describe("§13.3 online booking with a deposit, WhatsApp + email confirmation, live calendar", () => {
  test("§13.3 a client books on /b/salon-a with name + phone, pays a 20% deposit, gets WhatsApp + email; the receptionist's calendar shows it live", async ({ page, browser, request }) => {
    const s = await canadianSalon(page, "Salon A Toronto");
    // Stripe through the stand-in, a 20 % deposit.
    const u = `${Date.now().toString(36)}${(++n).toString(36)}`;
    await call(page, s.token, "/payments/connection", { provider: "stripe", secretKey: `sk_test_${u}e2eabcdef`, webhookSecret: `whsec_${u}e2eabcdef` }, "put");
    const now = await call<Record<string, unknown>>(page, s.token, "/booking-settings", undefined, "get");
    const keep = ["slotIntervalMin", "minNoticeMin", "maxAdvanceDays", "allowAnyStaff", "autoConfirm", "cancelWindowH", "rescheduleWindowH", "depositMode", "depositValue", "requireOtp", "waitlistEnabled", "termsText"];
    await call(page, s.token, "/booking-settings", { ...Object.fromEntries(keep.map((k) => [k, now[k]])), depositMode: "percent", depositValue: "20" }, "put");
    // WhatsApp connected, its booking confirmation template approved by Meta (the stand-in).
    const su = (await (await request.post(`${API}/dev/whatsapp/signup`, { data: {} })).json()) as { code: string; wabaId: string; phoneNumberId: string };
    await call(page, s.token, "/whatsapp/embedded-signup", su);
    await call(page, s.token, "/whatsapp/templates/booking_confirmed/submit?locale=en", {});
    const [tpl] = await sql<{ name: string }>("SELECT name FROM wa_templates WHERE meta_template_id IS NOT NULL AND event_key = 'booking_confirmed' AND wa_account_id IN (SELECT id FROM wa_accounts WHERE waba_id = $1)", [su.wabaId]);
    expect((await request.post(`${API}/dev/whatsapp/template-review`, { data: { wabaId: su.wabaId, name: tpl!.name, language: "en", event: "APPROVED" } })).status()).toBe(200);
    // A brand-new client: no profile yet; she says yes to WhatsApp with the booking page's tick box.
    const phone = mobile();
    const email = uniqueEmail("ann");

    // The receptionist has the day open in her own browser.
    const desk = await receptionist(page, browser, s.token);
    // Her page is live once its Socket.IO connection has been accepted (the "40{sid…}" connect packet).
    const connected = desk.waitForEvent("websocket", (ws) => ws.url().includes("/socket.io")).then((ws) => ws.waitForEvent("framereceived", (f) => String(f.payload).startsWith("40")));
    await desk.goto(`${WEB}/calendar/${DAY}`);
    await expect(desk.locator('main[data-view="calendar"]')).toBeVisible();
    await connected;
    await expect(desk.getByRole("button", { name: /Ann.*10:00–10:30/ })).toHaveCount(0);

    // The client books and pays the deposit: 20 % of CA$50.
    const client = await browser.newContext({ locale: "en-CA", timezoneId: "America/Toronto" });
    const cp = await client.newPage();
    await toDetails(cp, s, "10:00", { phone, email });
    const tick = cp.getByLabel("Send me booking messages from Salon A Toronto on WhatsApp");
    await expect(tick).not.toBeChecked();
    await tick.check();
    await expect(cp.getByTestId("deposit-due")).toContainText("10");
    await expect(cp.getByTestId("deposit-due")).not.toContainText("₹");
    await cp.getByTestId("confirm").click();
    await expect(cp).toHaveURL(/localhost:4000\/api\/v1\/dev\/pay\/cs_fake_/);
    await expect(cp.getByRole("heading", { name: /10\.00/ })).toBeVisible();
    await cp.locator("#pay").click();
    await expect(cp).toHaveURL(new RegExp(`${BOOK}/manage/A\\d+\\?paid=1$`));
    await expect(cp.getByTestId("manage-status")).toHaveText("Confirmed");
    await expect(cp.getByTestId("deposit")).toContainText("Deposit paid");

    // Live on the receptionist's calendar, without a reload.
    await expect(desk.getByRole("button", { name: /Ann.*10:00–10:30.*Confirmed/ })).toBeVisible({ timeout: 15_000 });

    // The tick box made her profile, opted in to WhatsApp.
    const [made] = await sql<{ opt_in_whatsapp: boolean }>("SELECT opt_in_whatsapp FROM clients WHERE phone_e164 = $1 AND tenant_id = (SELECT id FROM tenants WHERE slug = $2)", [phone, s.slug]);
    expect(made?.opt_in_whatsapp).toBe(true);
    // The email confirmation, exactly once…
    const mails = async () => ((await (await request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}&kind=booking_confirmation`)).json()) as { data: unknown[] }).data.length;
    await expect.poll(mails, { timeout: 15_000 }).toBe(1);
    // …and the WhatsApp one, as the approved template, to the client's number (Meta's ids have no "+").
    await expect
      .poll(
        async () => {
          const sent = (await (await request.get(`${API}/dev/channels?provider=whatsapp&account=${su.phoneNumberId}`)).json()) as { data: { body: { to?: string; template?: { name: string } } }[] };
          return sent.data.filter((c) => c.body.to === phone.slice(1) && c.body.template?.name === tpl!.name).length;
        },
        { timeout: 15_000 },
      )
      .toBe(1);
    expect(await mails()).toBe(1);
    // Both in the salon's message log.
    await page.goto(`${WEB}/workflows/log`);
    await expect(page.getByTestId("log-row").filter({ hasText: "WhatsApp" }).filter({ hasText: "Booking confirmed" })).toHaveCount(1);
    await client.close();
    await desk.context().close();
  });
});

test.describe("§13.4 two clients, one slot, the same moment", () => {
  test("§13.4 both press Confirm together: one is booked, the other gets 'slot taken' and fresh times without it", async ({ page, browser }) => {
    const s = await canadianSalon(page, "Salon A Race");
    const a = await browser.newContext({ locale: "en-CA", timezoneId: "America/Toronto" });
    const b = await browser.newContext({ locale: "en-CA", timezoneId: "America/Toronto" });
    const pa = await a.newPage();
    const pb = await b.newPage();
    await toDetails(pa, s, "11:00", { phone: mobile(), first: "Ann" });
    await toDetails(pb, s, "11:00", { phone: mobile(), first: "Bea" });
    await Promise.all([pa.getByTestId("confirm").click(), pb.getByTestId("confirm").click()]);

    const won = async (p: Page) => {
      await expect(p.getByTestId("done").or(p.getByTestId("taken"))).toBeVisible({ timeout: 15_000 });
      return (await p.getByTestId("done").count()) > 0;
    };
    const results = [await won(pa), await won(pb)];
    expect(results.filter(Boolean)).toHaveLength(1);
    const loser = results[0] ? pb : pa;
    await expect(loser.getByTestId("taken")).toBeVisible();
    // New times are offered, and 11:00 is no longer one of them.
    await expect(loser.getByTestId("slot").first()).toBeVisible();
    await expect(loser.getByTestId("slot").filter({ hasText: /^11:00/ })).toHaveCount(0);

    // Exactly one appointment holds the time.
    const from = `${DAY}T00:00:00-05:00`;
    const to = new Date(Date.parse(from) + 2 * 86_400_000).toISOString();
    const cal = await call<{ appointments: { startsAt: string; status: string }[] }>(page, s.token, `/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, undefined, "get");
    expect(cal.appointments.filter((x) => x.status !== "cancelled")).toHaveLength(1);
    await a.close();
    await b.close();
  });
});
