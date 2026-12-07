// Phase 7 end to end: after a visit the client rates it (PLAN.md §D "Post-visit review request + rating collection",
// §11): from the mailed review link or the manage link; happy clients are offered the salon's Google page.
import { expect, type Page, test } from "@playwright/test";
import { API } from "../support/session";
import { BOOK, bookPublic, call, DAY, dayList, rules, salon, type Salon } from "./fixtures";

test.use({ timezoneId: "America/Los_Angeles", locale: "en-GB" });

/** A booking from the salon's page, completed by the salon. */
async function visit(page: Page, s: Salon, hhmm: string, opts: { email?: string; complete?: boolean } = {}) {
  const b = await bookPublic(page, s, hhmm, { lastName: "Rao", ...(opts.email ? { email: opts.email } : {}) });
  const id = ((await dayList(page, s, DAY)) as unknown as { id: string; refCode: string }[]).find((a) => a.refCode === b.ref)!.id;
  if (opts.complete !== false) await call(page, s.token, `/appointments/${id}/complete`, {});
  const manage = new URL(b.manageUrl);
  return { ref: b.ref, token: manage.searchParams.get("token")!, manageUrl: b.manageUrl };
}

async function reviewMail(page: Page, to: string) {
  for (let i = 0; i < 100; i++) {
    const r = await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=review_request`);
    const m = ((await r.json()) as { data: { link: string; subject: string }[] }).data[0];
    if (m) return m;
    await page.waitForTimeout(100);
  }
  throw new Error(`no review request to ${to}`);
}

test.describe("Rating a visit", () => {
  test("the mailed link: five stars, a comment, then the salon's Google page is offered; the salon sees it", async ({ page }) => {
    const s = await salon(page);
    await rules(page, s, { googleReviewUrl: "https://g.page/r/phase-seven/review", reviewRequestDelayH: 0 });
    const email = `guest-${Date.now()}@example.com`;
    const v = await visit(page, s, "10:00", { email });
    const mail = await reviewMail(page, email);
    expect(mail.subject).toBe("How was your visit to Phase Seven Salon?");
    expect(mail.link).toContain(`${BOOK}/review/${s.slug}/${v.ref}?token=`);

    await page.goto(mail.link);
    await expect(page.getByTestId("review-salon")).toHaveText("Phase Seven Salon");
    await expect(page.getByTestId("review-visit")).toContainText("Cut with Asha");
    await expect(page.getByRole("heading", { name: "Hi Ann, how was your visit?" })).toBeVisible();
    // no stars yet: asked to choose
    await page.getByTestId("review-send").click();
    await expect(page.getByTestId("error")).toHaveText("Choose a rating first.");
    await page.getByTestId("star-5").check({ force: true });
    await expect(page.getByTestId("review-label")).toHaveText("Excellent");
    await page.getByLabel(/^Tell us more/).fill("Best cut in town");
    await page.getByTestId("review-send").click();
    await expect(page.getByTestId("review-thanks")).toContainText("Your review has been sent to Phase Seven Salon.");
    await expect(page.getByTestId("review-google")).toHaveAttribute("href", "https://g.page/r/phase-seven/review");

    // opening the link again: already reviewed, with the stars given
    await page.goto(mail.link);
    await expect(page.getByTestId("review-reviewed")).toContainText("You've already reviewed this visit");
    await expect(page.getByRole("img", { name: "5 out of 5" })).toBeVisible();

    const list = await call<{ average: number; data: { rating: number; comment: string; isPublic: boolean }[] }>(page, s.token, "/reviews", undefined, "get");
    expect(list.average).toBe(5);
    expect(list.data[0]).toMatchObject({ rating: 5, comment: "Best cut in town", isPublic: true });
    const pub = (await (await page.request.get(`${API}/public/${s.slug}/reviews`)).json()) as { data: { name: string }[] };
    expect(pub.data[0]!.name).toBe("Ann R.");
  });

  test("from the manage link of a completed visit; a low private rating is not offered Google and stays off the salon's page", async ({ page }) => {
    const s = await salon(page);
    await rules(page, s, { googleReviewUrl: "https://g.page/r/phase-seven/review" });
    const v = await visit(page, s, "11:00");
    await page.goto(v.manageUrl);
    await expect(page.getByTestId("manage-status")).toHaveText("Completed");
    await page.getByTestId("rate-visit").click();
    await expect(page).toHaveURL(new RegExp(`/review/${s.slug}/${v.ref}\\?token=`));
    await page.getByTestId("star-2").check({ force: true });
    await expect(page.getByTestId("review-label")).toHaveText("Not great");
    await page.getByLabel("Show my review on the salon's page").uncheck();
    await page.getByTestId("review-send").click();
    await expect(page.getByTestId("review-thanks")).toContainText("Phase Seven Salon will be in touch");
    await expect(page.getByTestId("review-google")).toHaveCount(0);
    // (the call-back task is checked in the API tests: the task list screens come in a later phase)
    const list = await call<{ data: { rating: number; isPublic: boolean }[] }>(page, s.token, "/reviews", undefined, "get");
    expect(list.data[0]).toMatchObject({ rating: 2, isPublic: false });
    const pub = (await (await page.request.get(`${API}/public/${s.slug}/reviews`)).json()) as { count: number };
    expect(pub.count).toBe(0);
  });

  test("a visit not over yet, a broken link, and a phone-sized screen", async ({ page }) => {
    const s = await salon(page);
    const v = await visit(page, s, "12:00", { complete: false });
    await page.goto(v.manageUrl);
    await expect(page.getByTestId("manage-status")).toHaveText("Confirmed");
    await expect(page.getByTestId("rate-visit")).toHaveCount(0);
    await page.goto(`${BOOK}/review/${s.slug}/${v.ref}?token=${v.token}`);
    await expect(page.getByTestId("review-not_yet")).toContainText("You can review your visit once it's over.");

    for (const url of [`${BOOK}/review/${s.slug}/${v.ref}?token=${v.token.slice(0, -3)}xyz`, `${BOOK}/review/${s.slug}/${v.ref}`, `${BOOK}/review/no-such-salon-x/${v.ref}?token=${v.token}`]) {
      await page.goto(url);
      await expect(page.getByTestId("review-missing")).toContainText("We couldn't find this visit");
    }

    await page.setViewportSize({ width: 375, height: 740 });
    const done = await visit(page, s, "13:00");
    await page.goto(`${BOOK}/review/${s.slug}/${done.ref}?token=${done.token}`);
    await page.getByTestId("star-4").check({ force: true });
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(375);
    await page.getByTestId("review-send").click();
    await expect(page.getByTestId("review-thanks")).toBeVisible();
  });
});
