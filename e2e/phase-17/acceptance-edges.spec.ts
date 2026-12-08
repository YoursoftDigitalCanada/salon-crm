// Phase 17 QA: edges of the §13 acceptance scenarios Developer C covered (e2e/phase-17/acceptance-*.spec.ts), for
// Canadian salons. Scenarios the app is meant to support are plain tests; "PROBE" tests check something the decisions
// (p17-devC-decisions.md) don't promise, record what the app does today (annotation "probe") and assert that, so a
// change shows up.
// - §13.3 PROBE: a declined card at the deposit. The payment stand-in (GET /dev/pay/:id) has Pay and "Cancel and go
//   back" only, no decline; the nearest a client can get is leaving the checkout unpaid.
// - §13.4: three browsers on one slot at the same moment: one booking, two "slot taken" with fresh times.
// - §13.6: Quebec (GST 5 % + QST 9.975 %, QST on the price before GST) and Alberta (GST only) at the till and on the sale.
// - §13.9: CASL's implied consent lasts two years: a "We miss you" (no visit in 730 days) skips a client with no
//   opt-in whose last visit is past two years, and reaches one with an opt-in.
// - §13.17: a paid sale for a client who never said yes to WhatsApp: no WhatsApp e-bill; the bill is emailed at once
//   (ebill.service, Phase 17 QA change).
import { expect, type Page, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, registerOwner, uniqueEmail, WEB } from "../support/session";

const BOOK = "http://localhost:4174";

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

async function call<T = { id: string }>(page: Page, token: string, path: string, data?: unknown, method = "post"): Promise<T> {
  const r = await page.request.fetch(`${API}${path}`, { method, headers: { authorization: `Bearer ${token}`, origin: WEB }, data });
  expect(r.ok(), `${path}: ${await r.text()}`).toBeTruthy();
  return (await r.json()) as T;
}

interface Salon {
  token: string;
  tenantId: string;
  slug: string;
  cut: string;
  asha: string;
}
async function torontoSalon(page: Page, name: string, timezone = "America/Toronto"): Promise<Salon> {
  const { token, tenantId } = await registerOwner(page, { businessName: name, timezone });
  const biz = await call<{ slug: string; currency: string; country: string }>(page, token, "/business", undefined, "get");
  expect(biz).toMatchObject({ currency: "CAD", country: "CA" });
  const cut = (await call(page, token, "/services", { name: "Cut", durationMin: 30, price: "50" })).id;
  // Two stylists, so the booking page shows its stylist step (with one it skips straight to the times).
  const asha = (await call(page, token, "/staff", { name: "Asha" })).id;
  const bela = (await call(page, token, "/staff", { name: "Bela" })).id;
  for (const id of [asha, bela]) await call(page, token, `/staff/${id}/services`, { services: [{ serviceId: cut }] }, "put");
  return { token, tenantId, slug: biz.slug, cut, asha };
}

let n = 0;
const mobile = () => `+1416${String(Date.now() % 10_000_000).padStart(7, "0").slice(0, 5)}${String(++n % 100).padStart(2, "0")}`;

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

/** WhatsApp connected through Meta's stand-in, with the event's English template approved. */
async function whatsappWith(page: Page, s: Salon, event: string) {
  const su = (await (await page.request.post(`${API}/dev/whatsapp/signup`, { data: {} })).json()) as { code: string; wabaId: string; phoneNumberId: string };
  await call(page, s.token, "/whatsapp/embedded-signup", su);
  await call(page, s.token, `/whatsapp/templates/${event}/submit?locale=en`, {});
  const [tpl] = await sql<{ name: string }>("SELECT name FROM wa_templates WHERE event_key = $1 AND wa_account_id IN (SELECT id FROM wa_accounts WHERE waba_id = $2)", [event, su.wabaId]);
  expect((await page.request.post(`${API}/dev/whatsapp/template-review`, { data: { wabaId: su.wabaId, name: tpl!.name, language: "en", event: "APPROVED" } })).status()).toBe(200);
  const sentTo = async (phone: string) =>
    ((await (await page.request.get(`${API}/dev/channels?provider=whatsapp&account=${su.phoneNumberId}`)).json()) as { data: { body: { to?: string; template?: { name: string } } }[] }).data.filter((c) => c.body.to === phone.slice(1));
  return { su, template: tpl!.name, sentTo };
}
const mailTo = async (page: Page, email: string, kind?: string) =>
  ((await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}${kind ? `&kind=${kind}` : ""}`)).json()).data as { subject: string }[]);

test.describe("§13.3 edge: the deposit isn't paid", () => {
  test("§13.3 PROBE a declined card: the stand-in can't decline, so the client leaves the checkout unpaid: no WhatsApp confirmation, only the 'pay your deposit' email, the time held, 'Waiting for your deposit'", async ({ page, browser }) => {
    test.info().annotations.push({ type: "probe", description: "PAYMENTS_MODE=fake has no 'decline' control (payments.controller.ts DevPayController: Pay / Cancel only); a real Stripe decline keeps the client on Stripe's page. Tested: leaving unpaid." });
    const s = await torontoSalon(page, "Deposit Decline Toronto");
    const u = `${Date.now().toString(36)}${(++n).toString(36)}`;
    await call(page, s.token, "/payments/connection", { provider: "stripe", secretKey: `sk_test_${u}e2eabcdef`, webhookSecret: `whsec_${u}e2eabcdef` }, "put");
    const now = await call<Record<string, unknown>>(page, s.token, "/booking-settings", undefined, "get");
    const keep = ["slotIntervalMin", "minNoticeMin", "maxAdvanceDays", "allowAnyStaff", "autoConfirm", "cancelWindowH", "rescheduleWindowH", "depositMode", "depositValue", "requireOtp", "waitlistEnabled", "termsText"];
    await call(page, s.token, "/booking-settings", { ...Object.fromEntries(keep.map((k) => [k, now[k]])), depositMode: "percent", depositValue: "20" }, "put");
    const wa = await whatsappWith(page, s, "booking_confirmed");
    const phone = mobile();
    const email = uniqueEmail("decline");
    await call(page, s.token, "/clients", { firstName: "Ann", lastName: "Roy", phone, email, optInWhatsapp: true });

    const ctx = await browser.newContext({ locale: "en-CA", timezoneId: "America/Toronto" });
    const cp = await ctx.newPage();
    await toDetails(cp, s, "10:00", { phone, email });
    await expect(cp.getByTestId("deposit-due")).toContainText("10");
    await cp.getByTestId("confirm").click();
    await expect(cp).toHaveURL(/\/dev\/pay\/cs_fake_/);
    await expect(cp.locator("#pay")).toBeVisible();
    await expect(cp.locator("#decline")).toHaveCount(0);
    await cp.locator("#cancel").click();
    await expect(cp).toHaveURL(new RegExp(`${BOOK}/manage/A\\d+\\?paid=0$`));
    await expect(cp.getByTestId("manage-status")).toHaveText("Waiting for your deposit");
    await expect(cp.getByTestId("pay-deposit")).toHaveAttribute("href", /\/dev\/pay\/cs_fake_/);

    // Nothing confirmed: no WhatsApp template, no confirmation email (give the queue a moment).
    await page.waitForTimeout(3000);
    expect((await wa.sentTo(phone)).filter((c) => c.body.template?.name === wa.template)).toHaveLength(0);
    // The one email is the hold ("Pay your deposit to keep your booking"), not a confirmation.
    expect((await mailTo(page, email, "booking_confirmation")).map((m) => m.subject)).toEqual([expect.stringMatching(/^Pay your deposit to keep your booking/)]);
    const [appt] = await sql<{ status: string; deposit_status: string }>("SELECT a.status, a.deposit_status FROM appointments a JOIN clients c ON c.id = a.client_id WHERE c.phone_e164 = $1", [phone]);
    expect(appt!.deposit_status).toBe("pending");
    test.info().annotations.push({ type: "probe", description: `appointment status while unpaid: ${appt!.status}` });
    // The time stays held for the client meanwhile.
    const slots = await (await page.request.get(`${API}/public/${s.slug}/availability?serviceIds=${s.cut}&staffId=${s.asha}&date=${DAY}`, { headers: { origin: BOOK } })).json();
    expect((slots.slots as { time: string }[]).map((x) => x.time)).not.toContain("10:00");
    await ctx.close();
  });
});

test.describe("§13.4 edge: three clients, one slot", () => {
  test("§13.4 three browsers press Confirm together: exactly one booked, two get 'slot taken' and fresh times without it", async ({ page, browser }) => {
    const s = await torontoSalon(page, "Race Of Three Toronto");
    const ctxs = await Promise.all([0, 1, 2].map(() => browser.newContext({ locale: "en-CA", timezoneId: "America/Toronto" })));
    const pages = await Promise.all(ctxs.map((c) => c.newPage()));
    for (const [i, p] of pages.entries()) await toDetails(p, s, "11:00", { phone: mobile(), first: ["Ann", "Bea", "Cy"][i] });
    await Promise.all(pages.map((p) => p.getByTestId("confirm").click()));
    const won = async (p: Page) => {
      await expect(p.getByTestId("done").or(p.getByTestId("taken"))).toBeVisible({ timeout: 20_000 });
      return (await p.getByTestId("done").count()) > 0;
    };
    const results = await Promise.all(pages.map(won));
    expect(results.filter(Boolean)).toHaveLength(1);
    for (const [i, p] of pages.entries()) {
      if (results[i]) continue;
      await expect(p.getByTestId("taken")).toBeVisible();
      await expect(p.getByTestId("slot").first()).toBeVisible();
      await expect(p.getByTestId("slot").filter({ hasText: /^11:00/ })).toHaveCount(0);
    }
    const rows = await sql<{ n: number }>("SELECT count(*)::int AS n FROM appointments WHERE tenant_id = $1 AND status <> 'cancelled' AND deleted_at IS NULL", [s.tenantId]);
    expect(rows[0]!.n).toBe(1);
    for (const c of ctxs) await c.close();
  });
});

test.describe("§13.6 edge: provinces other than Ontario", () => {
  async function till(page: Page, timezone: string, province: string) {
    const s = await torontoSalon(page, `Till ${province}`, timezone);
    await call(page, s.token, "/tax-rates/presets", { province });
    await page.goto(`${WEB}/pos`);
    await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Cut/ }).click();
    await expect(page.getByRole("listitem", { name: "Cut" })).toBeVisible();
    return s;
  }
  async function paidSale(page: Page, s: Salon) {
    const items = [{ type: "service", refId: s.cut, staffId: s.asha }];
    const open = await call<{ id: string; total: string }>(page, s.token, "/sales", { items });
    await call(page, s.token, `/sales/${open.id}/payments`, { payments: [{ method: "card", amount: open.total }] });
    const sale = await call<{ total: string; taxTotal: string; taxes: { code: string; name: string; rate: string; amount: string }[]; invoiceNo: string }>(page, s.token, `/sales/${open.id}`, undefined, "get");
    const pdf = await page.request.get(`${API}/sales/${open.id}/receipt.pdf`, { headers: { authorization: `Bearer ${s.token}`, origin: WEB } });
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()["content-type"]).toContain("application/pdf");
    return sale;
  }

  test("§13.6 Quebec: GST 5 % and QST 9.975 % as two lines, QST on the price (not on price + GST): CA$50 → 2.50 + 4.99 = 57.49", async ({ page }) => {
    const s = await till(page, "America/Toronto", "QC");
    const totals = page.getByTestId("totals");
    await expect(totals).toContainText(/GST 5 %/);
    await expect(totals).toContainText(/QST 9\.975 %/);
    await expect(totals).toContainText(/2\.50/);
    await expect(totals).toContainText(/4\.99/);
    await expect(totals).not.toContainText(/HST|PST/);
    await expect(page.getByTestId("total")).toHaveText(/57\.49/);
    const sale = await paidSale(page, s);
    expect(sale.total).toBe("57.49");
    expect(sale.taxes.map((t) => [t.code, t.amount])).toEqual(expect.arrayContaining([["GST", "2.50"], ["QST", "4.99"]]));
    expect(sale.taxes).toHaveLength(2);
  });

  test("§13.6 Alberta: GST 5 % only, no provincial line: CA$50 → 52.50", async ({ page }) => {
    const s = await till(page, "America/Edmonton", "AB");
    const totals = page.getByTestId("totals");
    await expect(totals).toContainText(/GST 5 %/);
    await expect(totals).not.toContainText(/HST|PST|QST|RST/);
    await expect(page.getByTestId("total")).toHaveText(/52\.50/);
    const sale = await paidSale(page, s);
    expect(sale.total).toBe("52.50");
    expect(sale.taxes.map((t) => [t.code, t.amount])).toEqual([["GST", "2.50"]]);
  });
});

test.describe("§13.9 edge: implied consent runs out after two years", () => {
  test("§13.9 'We miss you' at 730 days: a client with no opt-in whose last visit is 733 days ago gets nothing; one with an opt-in gets it", async ({ page, request }) => {
    const s = await torontoSalon(page, "Two Years Toronto");
    const flows = (await call<{ data: { id: string; presetKey: string | null; name: string; steps: unknown[]; conditions: unknown[] }[] }>(page, s.token, "/workflows", undefined, "get")).data;
    const miss = flows.find((f) => f.presetKey === "reactivation")!;
    await call(page, s.token, `/workflows/${miss.id}`, { name: miss.name, triggerType: "client.no_visit", triggerConfig: { days: 730 }, conditions: miss.conditions, steps: miss.steps, isActive: true }, "put");

    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const at11 = new Date(`${today}T11:00:00-05:00`);
    const noConsent = await call(page, s.token, "/clients", { firstName: "Noah", lastName: "Gone", email: uniqueEmail("noah"), optInMarketing: false });
    const optedIn = await call(page, s.token, "/clients", { firstName: "Olga", lastName: "Optin", email: uniqueEmail("olga"), optInMarketing: true });
    const longAgo = new Date(at11.getTime() - 733 * 86_400_000);
    await sql("UPDATE clients SET last_visit_at = $2 WHERE id = ANY($1::uuid[])", [[noConsent.id, optedIn.id], longAgo]);

    for (let i = 0; i < 2; i++) expect((await request.post(`${API}/dev/workflows/daily`, { data: { at: at11.toISOString() } })).status()).toBe(200);
    const sent = async (clientId: string) => (await sql<{ status: string }>("SELECT status FROM notification_log WHERE client_id = $1 AND event = 'reactivation'", [clientId])).length;
    await expect.poll(() => sent(optedIn.id), { timeout: 15_000 }).toBe(1);
    expect(await sent(noConsent.id)).toBe(0);
  });
});

test.describe("§13.17 edge: no WhatsApp opt-in", () => {
  test("§13.17 a paid sale for a client who never said yes to WhatsApp: no WhatsApp e-bill, the bill is emailed at once", async ({ page }) => {
    const s = await torontoSalon(page, "E-bill No Optin Toronto");
    const wa = await whatsappWith(page, s, "payment_receipt");
    const phone = mobile();
    const email = uniqueEmail("nooptin");
    const client = await call(page, s.token, "/clients", { firstName: "Maya", lastName: "Tremblay", phone, email, optInWhatsapp: false });
    const open = await call<{ id: string; total: string }>(page, s.token, "/sales", { clientId: client.id, items: [{ type: "service", refId: s.cut, staffId: s.asha }] });
    await call(page, s.token, `/sales/${open.id}/payments`, { payments: [{ method: "card", amount: open.total }] });
    // ebill.service: a client who can't get WhatsApp gets the bill by email at once, once per sale (queued through
    // notify, so the mail's kind is "notify:payment_receipt"; this client gets no other email).
    await expect.poll(async () => (await mailTo(page, email)).length, { timeout: 15_000 }).toBe(1);
    expect((await wa.sentTo(phone)).filter((c) => c.body.template?.name === wa.template)).toHaveLength(0);
    await page.waitForTimeout(2000);
    expect(await mailTo(page, email)).toHaveLength(1);
  });
});

