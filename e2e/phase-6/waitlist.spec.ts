// Phase 6 end to end: the waitlist with auto-offer. A client goes on the waitlist when nothing fits, time frees up
// and is offered to them automatically, and the front desk books it or passes it on.
import { expect, type Page, test } from "@playwright/test";
import { at, book, DAY, openDay, post, setup, type Setup } from "./fixtures";

test.use({ timezoneId: "America/Los_Angeles" });

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

/** Both stylists' mornings booked solid: cuts every half hour from 10:00 to 11:30. Returns Asha's, by time. */
async function fullMornings(page: Page, s: Setup) {
  const asha: Record<string, string> = {};
  for (const t of ["10:00", "10:30", "11:00", "11:30"]) {
    asha[t] = (await book(page, s, s.staff.asha, t)).id;
    await book(page, s, s.staff.bela, t);
  }
  return asha;
}
const client = (page: Page, s: Setup, firstName: string) =>
  post(page, s.token, "/clients", { firstName });
const wait = (page: Page, s: Setup, clientId: string) =>
  post(page, s.token, "/waitlist", {
    clientId,
    serviceId: s.cut,
    dateFrom: DAY,
    dateTo: DAY,
    timePref: "morning",
  });
const cancel = (page: Page, s: Setup, id: string) =>
  post(page, s.token, `/appointments/${id}/cancel`, {});

async function openWaitlist(page: Page) {
  await page.getByRole("button", { name: /^Waitlist/ }).click();
  return page.getByRole("dialog", { name: "Waitlist" });
}

test.describe("Waitlist", () => {
  test("add a client when nothing fits; a cancellation offers them the time; book it", async ({
    page,
  }) => {
    const s = await setup(page);
    const asha = await fullMornings(page, s);
    await client(page, s, "Anna");
    await openDay(page);
    const panel = await openWaitlist(page);
    await expect(panel.getByText("Nobody is waiting.")).toBeVisible();
    await panel.getByRole("button", { name: "Add to waitlist" }).click();
    const form = panel.getByRole("form", { name: "Add to waitlist" });
    await expect(form.getByRole("button", { name: "Add to waitlist" })).toBeDisabled();
    await form.getByPlaceholder("Search by name or phone").fill("Ann");
    await form.getByRole("button", { name: /^Anna/ }).click();
    await form.getByLabel("Service").selectOption({ label: "Cut · 30 min" });
    await form.getByLabel("From").fill(DAY);
    await form.getByLabel("Until").fill(DAY);
    await form.getByLabel("Time of day").selectOption({ label: "Mornings" });
    await form.getByLabel("Note").fill("Any stylist is fine");
    await form.getByRole("button", { name: "Add to waitlist" }).click();
    await expect(page.getByText("Added to the waitlist")).toBeVisible();
    const waiting = panel.getByRole("list", { name: "Waiting" });
    await expect(waiting.getByRole("listitem", { name: "Anna" })).toContainText(
      "Cut · Anyone available",
    );
    await expect(waiting.getByRole("listitem", { name: "Anna" })).toContainText("Mornings");
    await expect(panel.getByText("1 client waiting")).toBeVisible();

    // another device cancels Asha's 10:30: the offer appears here by itself
    await cancel(page, s, asha["10:30"]!);
    const offers = panel.getByRole("list", { name: "Offers" });
    const anna = offers.getByRole("listitem", { name: "Anna" });
    await expect(anna).toContainText("10:30 with Asha");
    await expect(panel.getByText("1 offer waiting for an answer")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("button", { name: "Waitlist, 1 offer waiting for an answer" }),
    ).toBeVisible();

    await (
      await openWaitlist(page)
    )
      .getByRole("list", { name: "Offers" })
      .getByRole("listitem", { name: "Anna" })
      .getByRole("button", { name: "Book it" })
      .click();
    await expect(page.getByText("Booked from the waitlist")).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Waitlist" })).toBeHidden();
    await expect(page.getByRole("button", { name: /^Anna.*10:30–11:00/ })).toBeVisible();
  });

  test("the client says no: the time goes to the next client", async ({ page }) => {
    const s = await setup(page);
    const asha = await fullMornings(page, s);
    await wait(page, s, (await client(page, s, "Anna")).id);
    await wait(page, s, (await client(page, s, "Bina")).id);
    await cancel(page, s, asha["11:00"]!);
    await openDay(page);
    const panel = await openWaitlist(page);
    const offers = panel.getByRole("list", { name: "Offers" });
    await expect(offers.getByRole("listitem", { name: "Anna" })).toContainText("11:00 with Asha");
    await expect(
      panel.getByRole("list", { name: "Waiting" }).getByRole("listitem", { name: "Bina" }),
    ).toBeVisible();
    await offers
      .getByRole("listitem", { name: "Anna" })
      .getByRole("button", { name: "Client said no" })
      .click();
    await expect(page.getByText("Offer passed on")).toBeVisible();
    await expect(offers.getByRole("listitem", { name: "Bina" })).toContainText("11:00 with Asha");
    await expect(
      panel.getByRole("list", { name: "Waiting" }).getByRole("listitem", { name: "Anna" }),
    ).toBeVisible();
  });

  test("booked by someone else meanwhile: it says so and the client keeps waiting", async ({
    page,
  }) => {
    const s = await setup(page);
    const asha = await fullMornings(page, s);
    await wait(page, s, (await client(page, s, "Anna")).id);
    await cancel(page, s, asha["10:00"]!);
    await openDay(page);
    const panel = await openWaitlist(page);
    const anna = panel
      .getByRole("list", { name: "Offers" })
      .getByRole("listitem", { name: "Anna" });
    await expect(anna).toContainText("10:00 with Asha");
    // the front desk on another device gives 10:00 to a walk-in
    await post(page, s.token, "/appointments", {
      serviceIds: [s.cut],
      staffId: s.staff.asha,
      startsAt: at("10:00"),
    });
    await anna.getByRole("button", { name: "Book it" }).click();
    await expect(
      page.getByText("That time has gone. The client is back on the waitlist."),
    ).toBeVisible();
    await expect(
      panel.getByRole("list", { name: "Waiting" }).getByRole("listitem", { name: "Anna" }),
    ).toBeVisible();
  });

  test("what can't be added, and taking someone off", async ({ page }) => {
    const s = await setup(page);
    await fullMornings(page, s);
    const anna = await client(page, s, "Anna");
    await wait(page, s, anna.id);
    await openDay(page);
    const panel = await openWaitlist(page);
    await panel.getByRole("button", { name: "Add to waitlist" }).click();
    const form = panel.getByRole("form", { name: "Add to waitlist" });
    await form.getByPlaceholder("Search by name or phone").fill("Ann");
    await form.getByRole("button", { name: /^Anna/ }).click();
    await form.getByLabel("Service").selectOption({ label: "Cut · 30 min" });
    await form.getByLabel("From").fill(DAY);
    const far = new Date(Date.parse(DAY) + 40 * 86_400_000).toISOString().slice(0, 10);
    await form.getByLabel("Until").fill(far);
    await form.getByRole("button", { name: "Add to waitlist" }).click();
    await expect(form.getByText("At most 31 days")).toBeVisible();
    await form.getByLabel("Until").fill(DAY);
    await form.getByRole("button", { name: "Add to waitlist" }).click();
    await expect(
      form.getByText("This client is already on the waitlist for this service"),
    ).toBeVisible();
    await form.getByRole("button", { name: "Cancel" }).click();

    await panel.getByRole("button", { name: "Take Anna off the waitlist" }).click();
    await expect(page.getByText("Taken off the waitlist")).toBeVisible();
    await expect(panel.getByText("Nobody is waiting.")).toBeVisible();
  });
});
