// The salon's mini-site on the booking page (PLAN.md §B "Salon mini-site: services + prices, staff, hours,
// address/map, reviews"): what a visitor sees under the service list before choosing anything.
import { expect, type Page, test } from "@playwright/test";
import { API, uniqueIp } from "../support/session";
import { BOOK, bookPublic, call, DAY, dayList, salon, type Salon } from "./fixtures";

test.use({ timezoneId: "America/Los_Angeles", locale: "en-GB" });

/** A completed visit at `hhmm`, rated through its manage link. */
async function rated(page: Page, s: Salon, hhmm: string, rating: number, comment: string, publish = true) {
  const b = await bookPublic(page, s, hhmm, { lastName: "Rao" });
  const id = ((await dayList(page, s, DAY)) as unknown as { id: string; refCode: string }[]).find((a) => a.refCode === b.ref)!.id;
  await call(page, s.token, `/appointments/${id}/complete`, {});
  const token = new URL(b.manageUrl).searchParams.get("token")!;
  const r = await page.request.post(`${API}/public/${s.slug}/reviews`, {
    headers: { origin: BOOK, "x-forwarded-for": uniqueIp() },
    data: { ref: b.ref, token, rating, comment, publish },
  });
  expect(r.status(), await r.text()).toBe(201);
}

test.describe("The salon's page", () => {
  test("team, opening hours, address with a map link and phone, then published reviews with a reply and more on request", async ({ page }) => {
    const s = await salon(page, "Phase Seven Salon");
    const branch = (await call<{ data: { id: string }[] }>(page, s.token, "/branches", undefined, "get")).data[0]!;
    await call(page, s.token, `/branches/${branch.id}`, { address: "1 King St W", city: "Toronto", phone: "+14165550134", lat: 43.6487, lng: -79.3774 }, "patch");

    // Seven visits: six reviews published (one with a reply), one kept private.
    const times = ["10:00", "10:30", "11:00", "11:30", "12:00", "12:30"];
    for (const [i, t] of times.entries()) await rated(page, s, t, i === 0 ? 4 : 5, `Visit ${i + 1} was great`);
    await rated(page, s, "13:00", 1, "Private complaint", false);
    const mine = await call<{ data: { id: string; comment: string }[] }>(page, s.token, "/reviews", undefined, "get");
    const first = mine.data.find((r) => r.comment === "Visit 1 was great")!;
    await call(page, s.token, `/reviews/${first.id}`, { reply: "Thank you, Ann!" }, "patch");

    await page.goto(`${BOOK}/b/${s.slug}`);
    const team = page.getByTestId("about-team");
    await expect(team).toContainText("Asha");
    await expect(team).toContainText("Senior stylist");
    await expect(team).toContainText("Bela");

    const hours = page.getByTestId("about-hours");
    await expect(hours.getByTestId("hours-1")).toHaveText(/Monday\s*10:00–20:00/);
    await expect(hours.getByTestId("hours-0")).toHaveText(/Sunday\s*Closed/);

    const where = page.getByTestId("about-where");
    await expect(where).toContainText("1 King St W, Toronto");
    await expect(where.getByTestId("map")).toHaveAttribute("href", "https://www.google.com/maps/search/?api=1&query=43.6487%2C-79.3774");
    await expect(where.getByTestId("call")).toHaveAttribute("href", "tel:+14165550134");

    const reviews = page.getByTestId("about-reviews");
    await expect(reviews.getByTestId("rating")).toContainText("4.8"); // (4 + 5×5) / 6, the private 1★ left out
    await expect(reviews.getByTestId("rating")).toContainText("6 reviews");
    await expect(reviews.getByTestId("public-review")).toHaveCount(5);
    await expect(reviews.getByTestId("public-review").first()).toContainText("Visit 6 was great"); // newest first
    await expect(reviews.getByTestId("public-review").first()).toContainText("Ann R. · with Asha");
    await expect(reviews).not.toContainText("Private complaint");
    await reviews.getByTestId("more-reviews").click();
    await expect(reviews.getByTestId("public-review")).toHaveCount(6);
    await expect(reviews.getByTestId("more-reviews")).toHaveCount(0);
    await expect(reviews.getByTestId("public-review").last().getByTestId("reply")).toHaveText("Reply from the salon: Thank you, Ann!");

    // The sections belong to the first step only.
    await page.getByTestId("service").filter({ hasText: "Cut" }).click();
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByTestId("about-hours")).toHaveCount(0);
  });

  test("a new salon: no reviews section, hours still shown, and it fits a phone", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const s = await salon(page, "Phase Seven Salon");
    await page.goto(`${BOOK}/b/${s.slug}`);
    await expect(page.getByTestId("about-hours")).toBeVisible();
    await expect(page.getByTestId("about-team")).toBeVisible();
    await expect(page.getByTestId("about-reviews")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });

  test("in French, the days and words are French", async ({ browser }) => {
    const ctx = await browser.newContext({ locale: "fr-CA" });
    const page = await ctx.newPage();
    const s = await salon(page, "Phase Seven Salon");
    await page.goto(`${BOOK}/b/${s.slug}`);
    await expect(page.getByRole("heading", { name: "Heures d'ouverture" })).toBeVisible();
    await expect(page.getByTestId("hours-0")).toHaveText(/dimanche\s*Fermé/);
    await ctx.close();
  });
});
