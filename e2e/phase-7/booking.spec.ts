// Phase 7 end to end: a client books on the salon's public page (PLAN.md §D), gets the manage link, and changes or
// cancels it themself; the waitlist when nothing suits; the salon's rules and the error states.
import { expect, type Page, test } from "@playwright/test";
import { API, WEB } from "../support/session";
import { at, BOOK, bookPublic, call, DAY, dayList, phone, rules, salon, WEDNESDAY } from "./fixtures";

// The browser is in Los Angeles: times must still show as the salon's (India) wall clock.
test.use({ timezoneId: "America/Los_Angeles", locale: "en-GB" });

async function chooseCutWith(page: Page, slug: string, who: "Asha" | "Anyone") {
  await page.goto(`${BOOK}/b/${slug}`);
  await expect(page.getByTestId("salon-name")).toHaveText("Phase Seven Salon");
  await page.getByTestId("service").filter({ hasText: "Cut" }).click();
  await expect(page.getByTestId("total")).toContainText("1 service");
  await page.getByRole("button", { name: "Continue" }).click();
  if (who === "Anyone") await page.getByTestId("staff-any").click();
  else await page.getByTestId("staff").filter({ hasText: who }).click();
  await page.locator(`[data-day="${DAY}"]`).click();
}

async function details(page: Page, over: { phone?: string; email?: string } = {}) {
  await page.getByLabel("First name").fill("Ann");
  await page.getByLabel(/^Last name/).fill("Rao");
  await page.getByLabel("Phone").fill(over.phone ?? phone());
  if (over.email) await page.getByLabel(/^Email/).fill(over.email);
}

test.describe("Booking on the public page", () => {
  test("service → stylist → day → time → details → done; the manage link shows it; the salon sees it; the email came", async ({ page }) => {
    const s = await salon(page);
    await chooseCutWith(page, s.slug, "Asha");
    const slot = page.getByTestId("slot").filter({ hasText: "10:00" });
    await expect(slot).toBeVisible();
    await slot.click();
    await expect(page.getByTestId("summary")).toContainText("Cut · 30 min · Asha");
    await expect(page.getByTestId("summary")).toContainText("10:00");
    const email = `ann.${Date.now()}@e2e.test`;
    await details(page, { email });
    await page.getByTestId("confirm").click();
    const done = page.getByTestId("done");
    await expect(done).toContainText("Booking confirmed!");
    await expect(done).toContainText("10:00");
    const ref = await page.getByTestId("ref").textContent();
    expect(ref).toMatch(/^A\d{5}$/);
    await expect(page.getByTestId("google")).toHaveAttribute("href", /calendar\.google\.com.*ctz=Asia%2FKolkata/);
    await expect(page.getByTestId("ics")).toHaveAttribute("href", new RegExp(`/public/${s.slug}/ics/${ref}\\?token=`));

    // the salon's calendar has it, as an online booking
    const list = await dayList(page, s, DAY);
    expect(list.find((a) => a.refCode === ref)).toMatchObject({ source: "online", items: [{ staffName: "Asha" }] });
    // the confirmation email carries the same manage link
    const mail = await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}&kind=booking_confirmation`);
    const m = (await mail.json()).data[0] as { subject: string; link: string };
    expect(m.subject).toBe("Booking confirmed — Cut at 10:00");

    await page.getByTestId("manage-link").click();
    await expect(page).toHaveURL(new RegExp(`/manage/${ref}\\?token=`));
    expect(new URL(m.link).search).toBe(new URL(page.url()).search);
    await expect(page.getByTestId("manage-status")).toHaveText("Confirmed");
    await expect(page.getByTestId("manage-what")).toHaveText("Cut");
    await expect(page.getByTestId("manage-when")).toContainText("10:00");
  });

  test("anyone + two services; the time is taken meanwhile: back to the times with a note, then another books", async ({ page }) => {
    const s = await salon(page);
    await page.goto(`${BOOK}/b/${s.slug}`);
    await page.getByTestId("service").filter({ hasText: "Cut" }).click();
    await page.getByTestId("service").filter({ hasText: "Colour" }).click();
    await expect(page.getByTestId("total")).toContainText("2 services");
    await expect(page.getByTestId("total")).toContainText("2,500");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByTestId("staff-any").click();
    await page.locator(`[data-day="${DAY}"]`).click();
    await page.getByTestId("slot").filter({ hasText: "10:00" }).click();
    await details(page);
    // both stylists' 10:00 go meanwhile
    await bookPublic(page, s, "10:00", { serviceIds: [s.cut, s.colour], staffId: s.asha });
    await bookPublic(page, s, "10:00", { serviceIds: [s.cut, s.colour], staffId: s.bela });
    await page.getByTestId("confirm").click();
    await expect(page.getByTestId("taken")).toBeVisible();
    await expect(page.getByTestId("slot").filter({ hasText: "10:00" })).toHaveCount(0);
    await page.getByTestId("slot").filter({ hasText: "12:00" }).click();
    await page.getByTestId("confirm").click(); // the details are kept
    await expect(page.getByTestId("done")).toContainText("Cut + Colour");
  });

  test("the API's field errors show under the field; nothing is booked", async ({ page }) => {
    const s = await salon(page);
    await chooseCutWith(page, s.slug, "Asha");
    await page.getByTestId("slot").filter({ hasText: "10:00" }).click();
    await details(page, { phone: "12345" });
    await page.getByTestId("confirm").click();
    await expect(page.locator("#phone-err")).toHaveText("That doesn't look like a phone number");
    await expect(page.getByLabel("Phone")).toHaveAttribute("aria-invalid", "true");
    expect(await dayList(page, s, DAY)).toHaveLength(0);
  });

  test("a salon that confirms by hand: 'Booking received'; the manage page says it waits for the salon", async ({ page }) => {
    const s = await salon(page);
    await rules(page, s, { autoConfirm: false });
    await chooseCutWith(page, s.slug, "Asha");
    await page.getByTestId("slot").filter({ hasText: "11:00" }).click();
    await details(page);
    await page.getByTestId("confirm").click();
    await expect(page.getByTestId("done")).toContainText("Booking received");
    await page.getByTestId("manage-link").click();
    await expect(page.getByTestId("manage-status")).toHaveText("Waiting for the salon to confirm");
  });

  test("nothing suits: join the waitlist; the salon sees the entry", async ({ page }) => {
    const s = await salon(page);
    await chooseCutWith(page, s.slug, "Anyone");
    await page.getByTestId("open-waitlist").click();
    await page.getByLabel("Time of day").selectOption("evening");
    await details(page);
    await page.getByTestId("join-waitlist").click();
    await expect(page.getByTestId("waitlisted")).toContainText("You're on the waitlist");
    const w = await call<{ serviceName: string; timePref: string; clientName: string; dateFrom: string }[]>(page, s.token, "/waitlist", undefined, "get");
    expect(w).toEqual([expect.objectContaining({ serviceName: "Cut", timePref: "evening", clientName: "Ann Rao", dateFrom: DAY })]);
  });

  test("unknown salon, a closed day and a language switch", async ({ page }) => {
    await page.goto(`${BOOK}/b/no-such-salon-here`);
    await expect(page.getByTestId("salon-missing")).toContainText("We couldn't find this salon");
    const s = await salon(page);
    await page.goto(`${BOOK}/b/${s.slug}`);
    await page.getByTestId("service").filter({ hasText: "Cut" }).click();
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByTestId("staff").filter({ hasText: "Bela" }).click();
    // Sundays are closed for a new salon: their day buttons are off
    const sunday = new Date(Date.parse(`${DAY}T12:00:00Z`) + 5 * 86_400_000).toISOString().slice(0, 10);
    await expect(page.locator(`[data-day="${sunday}"]`)).toBeDisabled();
    await page.getByLabel("Language").selectOption("hi");
    await expect(page.getByRole("heading", { name: "समय चुनें" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "आप क्या करवाना चाहेंगे?" })).toBeVisible();
  });
});

test.describe("The manage link", () => {
  test("change the time, then cancel; the times shown are the salon's; the freed time is bookable again", async ({ page }) => {
    const s = await salon(page);
    const b = await bookPublic(page, s, "10:00");
    await page.goto(`${BOOK}${new URL(b.manageUrl).pathname}${new URL(b.manageUrl).search}`);
    await expect(page.getByTestId("manage-when")).toContainText("10:00");
    await page.getByTestId("move").click();
    await page.locator(`[data-day="${WEDNESDAY}"]`).click();
    await page.getByTestId("slot").filter({ hasText: "15:30" }).click();
    await expect(page.getByTestId("manage-done")).toHaveText("Your booking has a new time.");
    await expect(page.getByTestId("manage-when")).toContainText("15:30");
    const moved = await dayList(page, s, WEDNESDAY);
    expect(moved.find((a) => a.refCode === b.ref)?.startsAt).toBe(at("15:30", WEDNESDAY));

    await page.getByTestId("cancel").click();
    await page.getByLabel(/^Reason/).fill("Travelling");
    await page.getByTestId("cancel-confirm").click();
    await expect(page.getByTestId("manage-status")).toHaveText("Cancelled");
    await expect(page.getByTestId("manage-done")).toHaveText("Your booking is cancelled.");
    await expect(page.getByTestId("move")).toHaveCount(0);
    await expect(page.getByTestId("book-again")).toBeVisible();
    // the time is free again for the next client
    const free = await page.request.get(`${API}/public/${s.slug}/availability?serviceIds=${s.cut}&staffId=${s.asha}&date=${WEDNESDAY}`);
    expect(((await free.json()).slots as { time: string }[]).some((x) => x.time === "15:30")).toBe(true);
  });

  test("too close to the time: no buttons, just 'call the salon'", async ({ page }) => {
    const s = await salon(page);
    await rules(page, s, { cancelWindowH: 720, rescheduleWindowH: 720 });
    const b = await bookPublic(page, s, "11:00");
    await page.goto(`${BOOK}${new URL(b.manageUrl).pathname}${new URL(b.manageUrl).search}`);
    await expect(page.getByTestId("too-late")).toContainText("Please call the salon");
    await expect(page.getByTestId("move")).toHaveCount(0);
    await expect(page.getByTestId("cancel")).toHaveCount(0);
  });

  test("a wrong, cut-short or missing token is a friendly not-found", async ({ page }) => {
    const s = await salon(page);
    const b = await bookPublic(page, s, "12:00");
    const token = new URL(b.manageUrl).searchParams.get("token")!;
    for (const q of [`?token=${token.slice(0, -3)}xyz`, `?token=${token.slice(0, 10)}`, ""]) {
      await page.goto(`${BOOK}/manage/${b.ref}${q}`);
      await expect(page.getByTestId("manage-missing")).toContainText("We couldn't find this booking");
    }
    await page.goto(`${BOOK}/manage/A99999?token=${token}`);
    await expect(page.getByTestId("manage-missing")).toBeVisible();
  });
});

test("the dashboard origin isn't needed: the booking site calls the API from its own origin", async ({ page }) => {
  const r = await page.request.get(`${API}/public/glow-studio`, { headers: { origin: "https://book.somewhere.example" } });
  expect(r.headers()["access-control-allow-origin"]).toBe("*");
  const me = await page.request.get(`${API}/auth/me`, { headers: { origin: "https://book.somewhere.example" } });
  expect(me.headers()["access-control-allow-origin"]).toBeUndefined();
  expect(WEB).toBe("http://localhost:4173");
});
