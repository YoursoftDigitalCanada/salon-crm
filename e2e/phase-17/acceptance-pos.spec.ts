// PLAN.md §13 final acceptance, scenario 6, for an Ontario salon: the receptionist checks the client in, the stylist
// completes, then the till (opened from the booking) takes 2 services + 1 product scanned by barcode, a 10 % coupon,
// HST, a tip and a split cash + card payment; the receipt goes by email; stock goes down; the client's stats, loyalty
// points and the stylist's commission follow. Payments by card are recorded at the till (no card terminal: as in
// e2e/phase-8). The India variant (GST inside the price, UPI) is e2e/phase-8/pos.spec.ts.
import { expect, test } from "@playwright/test";
import { torontoMobile } from "./phones";
import { API, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";

test.use({ locale: "en-CA", timezoneId: "America/Toronto" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

function nextTuesday(): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 2);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const DAY = nextTuesday();
const TOTAL_SPENT = "121.96";
const money = (s: string) => Number(/(\d+[.,]\d{2})/.exec(s.replace(/\s/g, ""))![1]!.replace(",", "."));

test.describe("§13.6 check-in, complete, checkout at the till", () => {
  test("§13.6 Ontario: 2 services + 1 barcode product, 10% coupon, HST, tip, split cash + card; receipt emailed; stock, stats, loyalty, commission updated", async ({ page, browser }) => {
    const o = await registerOwner(page, { businessName: "Till Salon Ontario", timezone: "America/Toronto" });
    const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
    const send = async <T = { id: string }>(method: string, url: string, data?: unknown): Promise<T> => {
      const r = await page.request.fetch(`${API}${url}`, { method, headers, data });
      expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
      return (await r.json()) as T;
    };
    await send("post", "/tax-rates/presets", { province: "ON" });
    const cut = await send("post", "/services", { name: "Cut", durationMin: 30, price: "50" });
    const dry = await send("post", "/services", { name: "Blow-dry", durationMin: 30, price: "30" });
    const asha = await send("post", "/staff", { name: "Asha" });
    await send("put", `/staff/${asha.id}/services`, { services: [{ serviceId: cut.id }, { serviceId: dry.id }] });
    await send("patch", `/staff/${asha.id}`, { commissionServicePct: "40" });
    const barcode = `0${Date.now()}`.slice(0, 13);
    const oil = await send("post", "/inventory/products", { name: "Argan oil", sellPrice: "35", openingStock: "5", isRetail: true, barcode });
    await send("put", "/loyalty-settings", { enabled: true, earnPerUnit: "1", pointValue: "0.05", minRedeem: 0, maxRedeemPct: 100 });
    await send("post", "/coupons", { code: "TEN", type: "percent", value: "10" });
    const email = uniqueEmail("mira");
    const client = await send("post", "/clients", { firstName: "Mira", lastName: "Shah", phone: torontoMobile(), email });
    const slug = (await send<{ slug: string }>("get", "/business")).slug;
    const slots = await (await page.request.get(`${API}/public/${slug}/availability?serviceIds=${cut.id},${dry.id}&staffId=${asha.id}&date=${DAY}`, { headers: { origin: "http://localhost:4174" } })).json();
    const ten = (slots.slots as { time: string; startsAt: string }[]).find((x) => x.time === "10:00")!;
    const appt = await send<{ id: string; refCode: string }>("post", "/appointments", { serviceIds: [cut.id, dry.id], staffId: asha.id, startsAt: ten.startsAt, clientId: client.id });

    // The receptionist and the stylist (Asha's login) join from their emailed invitations, each in their own browser.
    const join = async (role: "receptionist" | "staff", name: string) => {
      const who = uniqueEmail(role);
      await send("post", "/invitations", { email: who, role });
      let link = "";
      for (let i = 0; i < 100 && !link; i++) {
        link = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(who)}&kind=invitation`)).json()).data[0]?.link ?? "";
        if (!link) await page.waitForTimeout(50);
      }
      const ctx = await browser.newContext({ locale: "en-CA", timezoneId: "America/Toronto" });
      const p = await ctx.newPage();
      await p.emulateMedia({ reducedMotion: "reduce" });
      await p.goto(link);
      await p.getByLabel("Your name").fill(name);
      await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await p.getByRole("button", { name: "Accept and join" }).click();
      await expect(p.locator('main[data-view="dashboard"]')).toBeVisible();
      return { page: p, email: who };
    };
    const desk = await join("receptionist", "Rita Reception");
    const stylist = await join("staff", "Asha Stylist");
    const members = (await send<{ data: { id: string; email: string }[] }>("get", "/members")).data;
    await send("patch", `/staff/${asha.id}`, { memberId: members.find((m) => m.email === stylist.email)!.id });

    // The receptionist checks Mira in from her calendar.
    await desk.page.goto(`${WEB}/calendar/${DAY}`);
    await desk.page.getByRole("button", { name: /Mira Shah, 10:00–11:00/ }).click();
    const deskDetail = desk.page.getByRole("dialog", { name: "Mira Shah" });
    await deskDetail.getByRole("button", { name: "Check in" }).click();
    await expect(deskDetail.getByText("Checked in", { exact: true })).toBeVisible();
    // Asha completes it from hers.
    await stylist.page.goto(`${WEB}/calendar/${DAY}`);
    await stylist.page.getByRole("button", { name: /Mira Shah, 10:00–11:00/ }).click();
    const styDetail = stylist.page.getByRole("dialog", { name: "Mira Shah" });
    await styDetail.getByRole("button", { name: "Complete" }).click();
    await expect(styDetail.getByText("Completed", { exact: true })).toBeVisible();
    await desk.page.context().close();
    await stylist.page.context().close();

    // The owner checks out from the calendar.
    await page.goto(`${WEB}/calendar/${DAY}`);
    await page.getByRole("button", { name: /Mira Shah, 10:00–11:00/ }).click();
    const detail = page.getByRole("dialog", { name: "Mira Shah" });
    await expect(detail).toContainText("Completed");
    await detail.getByRole("button", { name: "Check out" }).click();

    // The till, from the booking: both services with Asha, the client filled in.
    await expect(page).toHaveURL(`${WEB}/pos/${appt.id}`);
    await expect(page.getByTestId("pos-client")).toContainText("Mira Shah");
    await expect(page.getByRole("listitem", { name: "Cut" }).getByLabel("Stylist for Cut")).toHaveValue(asha.id);
    await expect(page.getByRole("listitem", { name: "Blow-dry" }).getByLabel("Stylist for Blow-dry")).toHaveValue(asha.id);
    // The product by barcode (the scanner types it and presses Enter).
    await page.getByRole("tab", { name: "Products", exact: true }).click();
    const search = page.getByPlaceholder("Search products or scan a barcode");
    await search.fill(barcode);
    await search.press("Enter");
    await expect(page.getByRole("listitem", { name: "Argan oil" })).toBeVisible();
    // The 10 % coupon: 115 → 11.50 off before tax.
    const coupon = page.getByRole("form", { name: "Coupon" });
    await coupon.getByLabel("Coupon").fill("ten");
    await coupon.getByRole("button", { name: "Apply" }).click();
    await expect(page.getByTestId("coupon-applied")).toContainText(/11\.50 off/);
    await expect(page.getByTestId("totals")).toContainText(/HST 13 %/);
    await page.getByLabel("Tip").fill("5");
    // 103.50 + HST 13 % (13.46) + 5 tip = 121.96 (to the cent, as the API rounds).
    await expect(page.getByTestId("total")).toHaveText(/121\.96/);
    const total = money((await page.getByTestId("total").textContent())!);

    // Card 60, the rest in cash with change.
    await page.getByRole("button", { name: /^Charge/ }).click();
    const pay = page.getByRole("dialog");
    await pay.getByLabel("Way of paying 1").selectOption("card");
    await pay.getByLabel("Amount 1").fill("60");
    await pay.getByRole("button", { name: "Cash" }).click();
    await pay.getByLabel("Amount 2").fill("70");
    await expect(pay.getByTestId("change")).toHaveText(new RegExp((130 - total).toFixed(2).replace(".", "\\.")));
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    const done = page.getByRole("dialog");
    await expect(done.getByText("Sale complete")).toBeVisible();

    // The receipt by email, from the same screen.
    const receipt = done.getByRole("group", { name: "Receipt" });
    await receipt.getByRole("button", { name: "Email" }).click();
    await receipt.getByRole("form", { name: "Send the receipt by email" }).getByRole("button", { name: "Send" }).click();
    await expect(page.getByText(`Receipt sent to ${email}`)).toBeVisible();
    const mail = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}&kind=receipt`)).json()).data[0];
    expect(mail.attachments[0].filename).toMatch(/\.pdf$/);

    // What the API kept.
    const sale = (await send<{ data: Record<string, unknown>[] }>("get", "/sales")).data[0]!;
    // 115 − 11.50 = 103.50; HST 13 % = 13.46; tip 5 → 121.96.
    expect(sale).toMatchObject({ status: "paid", total: "121.96", taxTotal: "13.46", tipTotal: "5.00", discountTotal: "11.50", coupon: { code: "TEN" }, client: { name: "Mira Shah" } });
    expect(total).toBe(121.96);
    expect((sale.payments as { method: string; amount: string }[]).map((p) => [p.method, p.amount])).toEqual([
      ["card", "60.00"],
      ["cash", "61.96"],
    ]);
    // Stock: 5 → 4.
    const product = await send<{ stock: { qty: string }[] }>("get", `/inventory/products/${oil.id}`);
    expect(product.stock.map((l) => Number(l.qty))).toEqual([4]);
    // The visit is completed; the client's stats and loyalty follow.
    const after = await send<{ visitsCount: number; totalSpent: string; loyaltyPoints: number; lastVisitAt: string | null }>("get", `/clients/${client.id}`);
    expect(after.visitsCount).toBe(1);
    expect(after.totalSpent).toBe(TOTAL_SPENT);
    // 1 point per 1.00 spent before tax, after discounts (loyalty.service: floor of 103.50).
    expect(after.loyaltyPoints).toBe(103);
    expect(after.lastVisitAt).not.toBeNull();
    // Asha's commission: 40 % of the services she did, after the coupon.
    const period = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit" }).format(new Date()).slice(0, 7);
    const report = await send<{ data: { staffId: string; services: string; commission: string }[] }>("get", `/commissions/report?period=${period}`);
    // Services 80 less the coupon's 10 % = 72; 40 % of it = 28.80.
    expect(report.data.find((r) => r.staffId === asha.id)).toMatchObject({ services: "72.00", commission: "28.80" });
  });
});

