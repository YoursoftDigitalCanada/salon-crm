// Booking deposits (PLAN.md §0 "Booking deposits", Phase 7): the owner connects Stripe in Settings → Payments, a client
// books and pays at the checkout (the local test checkout in PAYMENTS_MODE=fake, which signs the real webhook), and the
// booking is confirmed on the manage page and in the calendar. Also: leaving the checkout unpaid, and a phone screen.
import { expect, type Page, test } from "@playwright/test";
import { API, WEB } from "../support/session";
import { BOOK, call, DAY, phone, rules, salon, type Salon } from "./fixtures";

let n = 0;
const keys = () => {
  const u = `${Date.now().toString(36)}${(++n).toString(36)}`;
  return { secretKey: `sk_test_${u}e2eabcdef`, webhookSecret: `whsec_${u}e2eabcdef` };
};

async function connectInSettings(page: Page) {
  const k = keys();
  await page.goto(`${WEB}/settings/payments`);
  await expect(page.getByTestId("payments-none")).toBeVisible();
  await expect(page.getByTestId("webhook-url")).toHaveText(/^http:\/\/localhost:4000\/api\/v1\/webhooks\/stripe\/[0-9a-f-]{36}$/);
  await page.getByRole("button", { name: "Save and connect" }).click();
  await expect(page.getByText("Paste the secret key: it starts with sk_test_ or sk_live_")).toBeVisible();
  await page.getByLabel("Secret key").fill(k.secretKey);
  await page.getByLabel("Webhook signing secret").fill(k.webhookSecret);
  await page.getByRole("button", { name: "Save and connect" }).click();
  await expect(page.getByText("Payment account connected")).toBeVisible();
  await expect(page.getByTestId("payments-connected")).toContainText(`Stripe · …${k.secretKey.slice(-4)}`);
  await expect(page.getByTestId("payments-connected")).toContainText("Test keys");
  // The keys are never shown again.
  await expect(page.locator("body")).not.toContainText(k.secretKey);
}

/** Through the booking page to the confirm step: Cut with Asha at 10:00 on DAY. */
async function toDetails(page: Page, s: Salon, time = "10:00") {
  await page.goto(`${BOOK}/b/${s.slug}`);
  await page.getByTestId("service").filter({ hasText: "Cut" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByTestId("staff").filter({ hasText: "Asha" }).click();
  await page.locator(`[data-day="${DAY}"]`).click();
  await page.getByTestId("slot").filter({ hasText: time }).click();
  await page.getByLabel("First name").fill("Ann");
  await page.getByLabel("Phone", { exact: true }).fill(phone());
}

test.use({ locale: "en-GB" });

test.describe("deposits", () => {
  test("owner connects Stripe; a client pays the deposit and the booking is confirmed everywhere", async ({ page }) => {
    const s = await salon(page, "Deposit Salon");
    await connectInSettings(page);
    await rules(page, s, { depositMode: "percent", depositValue: "20" });

    await toDetails(page, s);
    await expect(page.getByTestId("deposit-due")).toContainText("Deposit due now: ₹100");
    await page.getByTestId("confirm").click();
    await expect(page.getByRole("button", { name: "Book and pay deposit" })).toHaveCount(0);

    // The test checkout, played by the API.
    await expect(page).toHaveURL(/localhost:4000\/api\/v1\/dev\/pay\/cs_fake_/);
    await expect(page.getByRole("heading", { name: "₹100.00" })).toBeVisible();
    await page.locator("#pay").click();

    // Back on the booking site, on the manage page, without the key in the link.
    await expect(page).toHaveURL(new RegExp(`${BOOK}/manage/A\\d+\\?paid=1$`));
    await expect(page.getByTestId("manage-status")).toHaveText("Confirmed");
    await expect(page.getByTestId("deposit")).toHaveText("Deposit paid: ₹100");
    await expect(page.getByTestId("move")).toBeVisible();

    await page.goto(`${WEB}/calendar/${DAY}`);
    await page.getByRole("button", { name: /Ann, 10:00–10:30 · Cut, Confirmed/ }).click();
    await expect(page.getByRole("dialog").getByTestId("deposit")).toContainText("Deposit paid");
  });

  test("leaving the checkout unpaid: the time is held with a pay button until the client cancels", async ({ page }) => {
    const s = await salon(page, "Deposit Salon Two");
    await call(page, s.token, "/payments/connection", { provider: "stripe", ...keys() }, "put");
    await rules(page, s, { depositMode: "fixed", depositValue: "150" });

    await toDetails(page, s, "11:00");
    await expect(page.getByTestId("deposit-due")).toContainText("₹150");
    await page.getByRole("button", { name: "Book and pay deposit" }).click();
    await expect(page).toHaveURL(/\/dev\/pay\/cs_fake_/);
    await page.locator("#cancel").click();

    await expect(page).toHaveURL(new RegExp(`${BOOK}/manage/A\\d+\\?paid=0$`));
    await expect(page.getByTestId("manage-status")).toHaveText("Waiting for your deposit");
    await expect(page.getByTestId("deposit")).toContainText("The payment wasn't completed. You can try again until");
    await expect(page.getByTestId("pay-deposit")).toHaveAttribute("href", /\/dev\/pay\/cs_fake_/);
    await expect(page.getByTestId("move")).toHaveCount(0);

    // The calendar holds the time meanwhile.
    const slots = await (await page.request.get(`${API}/public/${s.slug}/availability?serviceIds=${s.cut}&staffId=${s.asha}&date=${DAY}`, { headers: { origin: BOOK } })).json();
    expect(slots.slots.map((x: { time: string }) => x.time)).not.toContain("11:00");

    await page.getByTestId("cancel").click();
    await page.getByRole("button", { name: "Yes, cancel" }).click();
    await expect(page.getByTestId("manage-status")).toHaveText("Cancelled");
    await expect(page.getByTestId("deposit")).toHaveText("The deposit wasn't paid in time, so this booking was released.");
    const after = await (await page.request.get(`${API}/public/${s.slug}/availability?serviceIds=${s.cut}&staffId=${s.asha}&date=${DAY}`, { headers: { origin: BOOK } })).json();
    expect(after.slots.map((x: { time: string }) => x.time)).toContain("11:00");
  });

  test.describe("on a phone", () => {
    test.use({ viewport: { width: 375, height: 812 } });
    test("the deposit line and the pay step fit a 375 px screen", async ({ page }) => {
      const s = await salon(page, "Deposit Salon Phone");
      await call(page, s.token, "/payments/connection", { provider: "stripe", ...keys() }, "put");
      await rules(page, s, { depositMode: "full", depositValue: "0" });
      await toDetails(page, s, "12:00");
      const due = page.getByTestId("deposit-due");
      await expect(due).toContainText("₹500");
      const box = (await due.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(375);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    });
  });
});
