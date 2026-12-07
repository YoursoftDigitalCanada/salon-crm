// The salon's Reviews page and review settings (PLAN.md §2 screens "Reviews", §D, §11): the owner sets how reviews are
// asked for, reads what clients said, filters it, shows or hides each review on the booking page, replies in public and
// deletes one; the front desk reads only; a phone screen.
import { expect, type Browser, type Page, test } from "@playwright/test";
import { API, PASSWORD, uniqueEmail, WEB } from "../support/session";
import { BOOK, call, rated, salon, type Salon } from "./fixtures";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

/** Four reviews: Asha 5★ and 4★ (published), Bela 1★ (published), Asha 3★ kept private. */
async function withReviews(page: Page, s: Salon) {
  await rated(page, s, "10:00", 5, "Lovely cut, thank you");
  await rated(page, s, "10:30", 4, "Good, a little late");
  await rated(page, s, "11:00", 1, "Rushed and uneven", true, { staffId: s.bela });
  await rated(page, s, "11:30", 3, "It was fine", false);
}

const published = async (page: Page, s: Salon) =>
  (await (await page.request.get(`${API}/public/${s.slug}/reviews`, { headers: { origin: BOOK } })).json()) as { count: number; data: { comment: string; reply: string | null }[] };

async function mailLink(page: Page, to: string, kind: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const m = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=${kind}`)).json()).data[0];
    if (m) return m.link as string;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no ${kind} mail to ${to}`);
}

async function join(page: Page, browser: Browser, s: Salon, role: string): Promise<Page> {
  const email = uniqueEmail(role);
  await call(page, s.token, "/invitations", { email, role });
  const link = await mailLink(page, email, "invitation");
  const other = await browser.newPage({ locale: "en-GB" });
  await other.emulateMedia({ reducedMotion: "reduce" });
  await other.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
  await other.getByLabel("Your name").fill("Rita Desk");
  await other.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await other.getByRole("button", { name: "Accept and join" }).click();
  await expect(other.locator('main[data-view="dashboard"]')).toBeVisible();
  return other;
}

test.describe("Reviews in the dashboard", () => {
  test("the owner reads, filters, shows, hides, replies and deletes; the booking page follows", async ({ page }) => {
    const s = await salon(page, "Review Desk Salon");
    await withReviews(page, s);

    await page.goto(`${WEB}/dashboard`);
    await page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Reviews" }).click();
    await expect(page).toHaveURL(`${WEB}/reviews`);
    await expect(page.getByTestId("average")).toContainText("3.3"); // (5 + 4 + 1 + 3) / 4: the salon sees every review
    await expect(page.getByTestId("average")).toContainText("4 reviews");
    await expect(page.getByTestId("bar-5")).toContainText("1");
    await expect(page.getByTestId("review")).toHaveCount(4);
    await expect(page.getByTestId("review").first()).toContainText("It was fine"); // newest first
    await expect(page.getByTestId("review").first()).toContainText("Hidden");

    // The unhappy one is flagged: a follow-up task was made for it.
    await page.getByTestId("bar-1").click();
    await expect(page.getByTestId("review")).toHaveCount(1);
    const low = page.getByTestId("review").first();
    await expect(low).toContainText("Rushed and uneven");
    await expect(low).toContainText("with Bela");
    await expect(low).toContainText("Follow-up task created");
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(page.getByTestId("review")).toHaveCount(4);

    // By stylist.
    await page.getByRole("button", { name: "Stylist" }).click();
    await page.locator(".select-pop").getByText("Asha", { exact: true }).click();
    await expect(page.getByTestId("review")).toHaveCount(3);
    await page.getByRole("button", { name: "Clear filters" }).click();

    // Show the private one on the page; hide the 1★ one.
    await page.getByRole("tab", { name: "Hidden" }).click();
    await expect(page.getByTestId("review")).toHaveCount(1);
    await page.getByTestId("review").getByRole("button", { name: "Show on page" }).click();
    await expect(page.getByText("Shown on your booking page")).toBeVisible();
    await expect(page.getByTestId("review")).toHaveCount(0);
    await expect(page.getByText("No reviews match these filters")).toBeVisible();
    await page.getByRole("tab", { name: "All" }).click();
    await page.getByTestId("review").filter({ hasText: "Rushed and uneven" }).getByRole("button", { name: "Hide" }).click();
    await expect(page.getByTestId("review").filter({ hasText: "Rushed and uneven" })).toContainText("Hidden");
    let pub = await published(page, s);
    expect(pub.count).toBe(3);
    expect(pub.data.map((r) => r.comment)).not.toContain("Rushed and uneven");
    expect(pub.data.map((r) => r.comment)).toContain("It was fine");

    // Reply in public, then change and remove it.
    const happy = page.getByTestId("review").filter({ hasText: "Lovely cut" });
    await happy.getByRole("button", { name: "Reply" }).click();
    await expect(happy.getByRole("button", { name: "Post reply" })).toBeDisabled();
    await happy.getByLabel("Your reply").fill("Thank you, Ann! See you soon.");
    await happy.getByRole("button", { name: "Post reply" }).click();
    await expect(happy.getByTestId("reply")).toContainText("Thank you, Ann! See you soon.");
    pub = await published(page, s);
    expect(pub.data.find((r) => r.comment === "Lovely cut, thank you")!.reply).toBe("Thank you, Ann! See you soon.");
    await happy.getByRole("button", { name: "Edit reply" }).click();
    await expect(happy.getByLabel("Your reply")).toHaveValue("Thank you, Ann! See you soon.");
    await happy.getByRole("button", { name: "Cancel" }).click();
    await happy.getByRole("button", { name: "Remove reply" }).click();
    await expect(page.getByText("Reply removed")).toBeVisible();
    await expect(happy.getByTestId("reply")).toHaveCount(0);

    // Delete one: asked first, then gone here and from the booking page.
    const meh = page.getByTestId("review").filter({ hasText: "Good, a little late" });
    await meh.getByRole("button", { name: /Delete the review from Ann Rao/ }).click();
    const dialog = page.getByRole("dialog", { name: "Delete this review?" });
    await dialog.getByRole("button", { name: "Delete review" }).click();
    await expect(page.getByTestId("review")).toHaveCount(3);
    await expect(page.getByTestId("average")).toContainText("3 reviews");
    expect((await published(page, s)).data.map((r) => r.comment)).not.toContain("Good, a little late");

    // The client's name opens their profile.
    await page.getByTestId("review").first().getByRole("button", { name: "Ann Rao", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${WEB}/contacts/[0-9a-f-]{36}$`));
  });

  test("review settings: asking after a visit, the delay and the Google link, with bad input shown on the field", async ({ page }) => {
    const s = await salon(page, "Review Settings Salon");
    await page.goto(`${WEB}/settings/booking`);
    const delay = page.getByLabel("Send it after (hours)");
    await expect(delay).toHaveValue("2");
    await page.getByLabel("Google review link").fill("http://g.page/r/glow/review");
    await delay.fill("200");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Must start with https://")).toBeVisible();
    await expect(page.getByText("At most 168 hours (7 days)")).toBeVisible();

    await page.getByLabel("Google review link").fill("https://g.page/r/glow/review");
    await delay.fill("0");
    await page.getByLabel(/Ask for a review after each visit/).uncheck();
    await expect(delay).toBeDisabled();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Saved.")).toBeVisible();
    const saved = await call<Record<string, unknown>>(page, s.token, "/booking-settings", undefined, "get");
    expect(saved).toMatchObject({ googleReviewUrl: "https://g.page/r/glow/review", reviewRequests: false, reviewRequestDelayH: 0 });

    await page.reload();
    await expect(page.getByLabel("Google review link")).toHaveValue("https://g.page/r/glow/review");
    await expect(page.getByLabel(/Ask for a review after each visit/)).not.toBeChecked();

    // The page's own link to these settings.
    await page.goto(`${WEB}/reviews`);
    await expect(page.getByText("No reviews yet").first()).toBeVisible();
    await page.getByRole("button", { name: "Review settings" }).click();
    await expect(page).toHaveURL(`${WEB}/settings/booking`);
  });

  test("the front desk reads reviews but can't change them", async ({ page, browser }) => {
    const s = await salon(page, "Review Front Desk Salon");
    await withReviews(page, s);
    const desk = await join(page, browser, s, "receptionist");
    await desk.goto(`${WEB}/reviews`);
    await expect(desk.getByTestId("review")).toHaveCount(4);
    await expect(desk.getByRole("button", { name: "Hide" })).toHaveCount(0);
    await expect(desk.getByRole("button", { name: "Reply" })).toHaveCount(0);
    await expect(desk.getByRole("button", { name: "Review settings" })).toHaveCount(0);
    await desk.close();
  });

  test.describe("on a phone", () => {
    test.use({ viewport: { width: 375, height: 812 } });
    test("the summary and the reviews fit a 375 px screen", async ({ page }) => {
      const s = await salon(page, "Review Phone Salon");
      await withReviews(page, s);
      await page.goto(`${WEB}/reviews`);
      await expect(page.getByTestId("review")).toHaveCount(4);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    });
  });
});
