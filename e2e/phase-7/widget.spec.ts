// The embeddable widget and QR code (PLAN.md §2D "Embeddable widget", "QR code"): the owner copies the code from
// Settings → Online booking; on the salon's own website (another origin, played by page.route) the "Book now" button
// opens booking over the page and a booking made there shows as coming from the website; the inline version grows with
// its content; a deposit opens the checkout in a new tab; a bad salon name shows nothing; a phone screen.
import { expect, type FrameLocator, type Page, test } from "@playwright/test";
import { WEB } from "../support/session";
import { BOOK, call, DAY, dayList, phone, rules, salon, type Salon } from "./fixtures";

test.use({ locale: "en-GB", permissions: ["local-network-access"] });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

// The salon's site, on its own origin. Here the booking site runs on localhost, so Chrome's Local Network Access check
// would ask the visitor before another site may load from it; in production the widget comes from the public booking
// host and nothing is asked. The test grants that permission to stand in for the public host.
const SITE = "http://glow-salon.localhost:4999";

/** The salon's own website: a page with `body` in it, at SITE. */
async function site(page: Page, body: string) {
  await page.route(`${SITE}/**`, (r) =>
    r.fulfill({ contentType: "text/html", body: `<!doctype html><html><head><title>Glow Studio</title></head><body><h1>Glow Studio</h1>${body}</body></html>` }),
  );
  await page.addInitScript(() => {
    (window as unknown as { booked: number }).booked = 0;
    document.addEventListener("salon-booking:booked", () => {
      (window as unknown as { booked: number }).booked++;
    });
  });
  await page.goto(`${SITE}/`);
}

/** Through the booking page inside the frame to the confirm step. */
async function choose(f: FrameLocator, time: string) {
  await f.getByTestId("service").filter({ hasText: "Cut" }).click();
  await f.getByRole("button", { name: "Continue" }).click();
  await f.getByTestId("staff").filter({ hasText: "Asha" }).click();
  await f.locator(`[data-day="${DAY}"]`).click();
  await f.getByTestId("slot").filter({ hasText: time }).click();
  await f.getByLabel("First name").fill("Ann");
  await f.getByLabel("Phone").fill(phone());
}

const sourceAt = async (page: Page, s: Salon, hhmm: string) =>
  ((await dayList(page, s, DAY)) as unknown as { source: string; startsAt: string }[]).find((a) => a.startsAt === new Date(`${DAY}T${hhmm}:00+05:30`).toISOString())?.source;

test.describe("Online booking: link, QR code and widget", () => {
  test("the owner gets the link, a QR code to download and the code for their website", async ({ page }) => {
    const s = await salon(page, "Widget Salon");
    await page.goto(`${WEB}/settings/online`);
    const url = `${BOOK}/b/${s.slug}`;
    await expect(page.getByTestId("booking-url")).toHaveText(url);
    await expect(page.getByTestId("qr")).toHaveAttribute("alt", `QR code for ${url}`);
    await expect(page.getByTestId("qr")).toHaveAttribute("src", /^data:image\/svg\+xml/);

    const png = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download PNG" }).click();
    expect((await png).suggestedFilename()).toBe(`booking-qr-${s.slug}.png`);
    const svg = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download SVG" }).click();
    expect((await svg).suggestedFilename()).toBe(`booking-qr-${s.slug}.svg`);

    const code = page.getByTestId("widget-code");
    await expect(code).toHaveValue(`<script src="${BOOK}/widget.js" data-salon="${s.slug}" async></script>`);
    await page.getByLabel("Button text").fill("Book a chair");
    await page.getByLabel("Corner").selectOption("left");
    await expect(code).toHaveValue(`<script src="${BOOK}/widget.js" data-salon="${s.slug}" data-label="Book a chair" data-position="left" async></script>`);
    await page.getByRole("tab", { name: "On the page" }).click();
    await expect(code).toHaveValue(`<script src="${BOOK}/widget.js" data-salon="${s.slug}" data-mode="inline" async></script>`);
    await page.getByText("Site builder doesn't allow scripts?").click();
    await expect(page.getByTestId("iframe-code")).toHaveValue(new RegExp(`^<iframe src="${BOOK}/b/${s.slug}\\?embed=1" title="Book at Widget Salon"`));
  });

  test("on the salon's own website: the button opens booking over the page; the booking shows as from the website", async ({ page }) => {
    const s = await salon(page, "Widget Salon Two");
    await site(page, `<p>Welcome.</p><a href="#" data-salon-book>Book online</a><script src="${BOOK}/widget.js" data-salon="${s.slug}" data-label="Book a chair" async></script>`);
    const button = page.getByRole("button", { name: "Book a chair" });
    await expect(button).toBeVisible();
    await expect(page.locator("iframe")).toHaveCount(0); // nothing loads until asked

    await button.click();
    const dialog = page.getByRole("dialog", { name: "Book a chair" });
    await expect(dialog).toBeVisible();
    await expect(page.getByRole("button", { name: "Close" })).toBeFocused();
    const f = page.frameLocator('iframe[data-salon-booking-frame]');
    await choose(f, "10:00");
    await f.getByTestId("confirm").click();
    await expect(f.getByTestId("done")).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as unknown as { booked: number }).booked)).toBe(1);
    expect(await sourceAt(page, s, "10:00")).toBe("widget");

    // Escape closes and gives focus back; opening again keeps the client's place.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(button).toBeFocused();
    await page.getByRole("link", { name: "Book online" }).click();
    await expect(dialog).toBeVisible();
    await expect(f.getByTestId("done")).toBeVisible();
    await page.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toBeHidden();
  });

  test("inline on a page: as tall as its content, no inner scrollbar", async ({ page }) => {
    const s = await salon(page, "Widget Salon Inline");
    await site(page, `<div id="book"></div><script src="${BOOK}/widget.js" data-salon="${s.slug}" data-mode="inline" data-target="#book" async></script>`);
    const frame = page.locator("#book iframe");
    await expect(frame).toBeVisible();
    const f = page.frameLocator("#book iframe");
    await expect(f.getByTestId("service").first()).toBeVisible();
    // The frame follows the page inside it (not the 640 px it starts at).
    await expect.poll(async () => (await frame.boundingBox())!.height).not.toBe(640);
    const fr = page.frames().find((x) => x.url().includes("embed=1"))!;
    const { scroll, client } = await fr.evaluate(() => ({ scroll: document.documentElement.scrollHeight, client: document.documentElement.clientHeight }));
    expect(scroll - client).toBeLessThanOrEqual(1);
    // and grows when the page inside does
    const before = (await frame.boundingBox())!.height;
    await f.getByTestId("service").filter({ hasText: "Cut" }).click();
    await f.getByRole("button", { name: "Continue" }).click();
    await f.getByTestId("staff").filter({ hasText: "Asha" }).click();
    await expect.poll(async () => (await frame.boundingBox())!.height).not.toBe(before);
    expect(await sourceAt(page, s, "10:00")).toBeUndefined();
  });

  test("a deposit inside the widget: the checkout opens in a new tab, the frame stays put", async ({ page, context }) => {
    const s = await salon(page, "Widget Deposit Salon");
    const u = `${Date.now().toString(36)}w`;
    await call(page, s.token, "/payments/connection", { provider: "stripe", secretKey: `sk_test_${u}e2eabcdef`, webhookSecret: `whsec_${u}e2eabcdef` }, "put");
    await rules(page, s, { depositMode: "percent", depositValue: "20" });
    await site(page, `<script src="${BOOK}/widget.js" data-salon="${s.slug}" async></script>`);
    await page.getByRole("button", { name: "Book now" }).click();
    const f = page.frameLocator("iframe[data-salon-booking-frame]");
    await choose(f, "11:00");
    await f.getByRole("button", { name: "Book and pay deposit" }).click();
    await expect(f.getByRole("heading", { name: "Pay the deposit to confirm" })).toBeVisible();
    await expect(f.getByText("The payment opens in a new tab.")).toBeVisible();
    const pay = f.getByTestId("pay-deposit");
    await expect(pay).toHaveAttribute("target", "_blank");
    const tab = context.waitForEvent("page");
    await pay.click();
    const checkout = await tab;
    await expect(checkout).toHaveURL(/localhost:4000\/api\/v1\/dev\/pay\/cs_fake_/);
    await checkout.locator("#pay").click();
    await expect(checkout.getByTestId("manage-status")).toHaveText("Confirmed");
    expect(await sourceAt(page, s, "11:00")).toBe("widget");
    await expect(page).toHaveURL(`${SITE}/`); // the salon's site never left
  });

  test("a wrong salon name shows nothing and says why in the console", async ({ page }) => {
    const warnings: string[] = [];
    page.on("console", (m) => m.type() === "warning" && warnings.push(m.text()));
    await site(page, `<script src="${BOOK}/widget.js" data-salon="Not a salon!" async></script>`);
    await expect.poll(() => warnings.some((w) => w.includes("data-salon must be"))).toBe(true);
    await expect(page.getByRole("button", { name: "Book now" })).toHaveCount(0);
  });

  test.describe("on a phone", () => {
    test.use({ viewport: { width: 375, height: 812 } });
    test("the booking window fills the screen and nothing sticks out", async ({ page }) => {
      const s = await salon(page, "Widget Phone Salon");
      await site(page, `<script src="${BOOK}/widget.js" data-salon="${s.slug}" async></script>`);
      await page.getByRole("button", { name: "Book now" }).click();
      const box = (await page.locator("iframe[data-salon-booking-frame]").boundingBox())!;
      expect(box.width).toBe(375);
      const f = page.frameLocator("iframe[data-salon-booking-frame]");
      await expect(f.getByTestId("service").first()).toBeVisible();
      const fr = page.frames().find((x) => x.url().includes("embed=1"))!;
      expect(await fr.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    });
  });
});
