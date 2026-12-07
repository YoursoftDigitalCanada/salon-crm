// Phase 6 end to end: group classes. Schedule one, add and remove clients, a full class, the stylist's time it takes,
// and cancelling it.
import { expect, type Page, test } from "@playwright/test";
import { at, DAY, openDay, post, setup, type Setup } from "./fixtures";

test.use({ timezoneId: "America/Los_Angeles" });

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

/** A 60-minute group service for up to 3, which Asha runs. */
async function withYoga(page: Page, s: Setup) {
  const yoga = (
    await post(page, s.token, "/services", {
      name: "Yoga",
      durationMin: 60,
      price: "300",
      capacity: 3,
    })
  ).id;
  await post(
    page,
    s.token,
    `/staff/${s.staff.asha}/services`,
    { services: [{ serviceId: s.cut }, { serviceId: yoga }] },
    "put",
  );
  return yoga;
}
const scheduled = (page: Page, s: Setup, serviceId: string, capacity?: number) =>
  post(page, s.token, "/classes", {
    serviceId,
    staffId: s.staff.asha,
    startsAt: at("11:00"),
    ...(capacity ? { capacity } : {}),
  });
const client = (page: Page, s: Setup, firstName: string) =>
  post(page, s.token, "/clients", { firstName });
const yogaBlock = (page: Page, places: string) =>
  page.getByRole("button", { name: `Yoga, 11:00–12:00 · ${places}, Asha` });

test.describe("Classes", () => {
  test("schedule a class from the calendar", async ({ page }) => {
    const s = await setup(page);
    await withYoga(page, s);
    await openDay(page);
    await page.getByRole("button", { name: "New class" }).click();
    const dialog = page.getByRole("dialog", { name: "New class" });
    await expect(dialog.getByRole("button", { name: "Create class" })).toBeDisabled();
    await dialog.getByLabel("Class").selectOption({ label: "Yoga · up to 3" });
    await dialog.getByLabel("Stylist").selectOption({ label: "Asha" });
    await dialog.getByLabel("Time").fill("11:00");
    await dialog.getByRole("button", { name: "Create class" }).click();
    await expect(page.getByText("Class scheduled")).toBeVisible();
    await expect(dialog).toBeHidden();
    await expect(yogaBlock(page, "0/3 booked")).toBeVisible();
  });

  test("outside the stylist's hours it asks first", async ({ page }) => {
    const s = await setup(page);
    await withYoga(page, s);
    await openDay(page);
    await page.getByRole("button", { name: "New class" }).click();
    const dialog = page.getByRole("dialog", { name: "New class" });
    await dialog.getByLabel("Class").selectOption({ label: "Yoga · up to 3" });
    await dialog.getByLabel("Stylist").selectOption({ label: "Asha" });
    await dialog.getByLabel("Time").fill("19:30");
    await dialog.getByRole("button", { name: "Create class" }).click();
    await expect(dialog.getByText("Asha doesn't work then.")).toBeVisible();
    await dialog.getByRole("button", { name: "Create anyway" }).click();
    await expect(page.getByText("Class scheduled")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Yoga, 19:30–20:30/ })).toBeVisible();
  });

  test("add clients, take one out and change the number of places", async ({ page }) => {
    const s = await setup(page);
    const yoga = await withYoga(page, s);
    await scheduled(page, s, yoga);
    await client(page, s, "Anna");
    await client(page, s, "Bina");
    await openDay(page);
    await yogaBlock(page, "0/3 booked").click();
    const detail = page.getByRole("dialog", { name: "Yoga" });
    await expect(detail.getByText("Nobody has joined yet.")).toBeVisible();
    for (const name of ["Anna", "Bina"]) {
      await detail.getByPlaceholder("Search by name or phone").fill(name.slice(0, 3));
      await detail.getByRole("button", { name: new RegExp(`^${name}`) }).click();
      await expect(
        detail.getByRole("list", { name: "Clients in this class" }).getByText(name),
      ).toBeVisible();
    }
    await expect(detail.getByText("2/3 booked")).toBeVisible();
    await expect(detail.getByText("1 place left")).toBeVisible();
    // Anna is in already
    await detail.getByPlaceholder("Search by name or phone").fill("Ann");
    await expect(detail.getByRole("button", { name: /Anna Already in/ })).toBeDisabled();

    await detail.getByRole("button", { name: "Remove Anna" }).click();
    await expect(detail.getByText("1/3 booked")).toBeVisible();
    await detail.getByLabel("Places").fill("2");
    await detail.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Places updated")).toBeVisible();
    await expect(detail.getByText("1/2 booked")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(yogaBlock(page, "1/2 booked")).toBeVisible();
  });

  test("a full class says so and takes no more", async ({ page }) => {
    const s = await setup(page);
    const yoga = await withYoga(page, s);
    const c = await scheduled(page, s, yoga, 2);
    for (const n of ["Anna", "Bina"])
      await post(page, s.token, `/classes/${c.id}/attendees`, {
        clientId: (await client(page, s, n)).id,
      });
    await openDay(page);
    await yogaBlock(page, "2/2 booked").click();
    const detail = page.getByRole("dialog", { name: "Yoga" });
    await expect(detail.getByText("Full", { exact: true })).toBeVisible();
    await expect(detail.getByRole("heading", { name: "Add a client" })).toHaveCount(0);
  });

  test("the class takes the stylist's time; cancelling it gives the time back", async ({
    page,
  }) => {
    const s = await setup(page);
    const yoga = await withYoga(page, s);
    await scheduled(page, s, yoga);
    await openDay(page);
    await page.getByRole("button", { name: "New appointment" }).click();
    const booking = page.getByRole("dialog", { name: "New appointment" });
    await booking.getByLabel("Add a service").selectOption({ label: "Cut · 30 min" });
    await booking.getByLabel("Stylist").selectOption({ label: "Asha" });
    const times = booking.getByRole("radiogroup", { name: "Free times" });
    await expect(times.getByRole("radio", { name: "10:30" })).toBeVisible();
    await expect(times.getByRole("radio", { name: "11:00" })).toHaveCount(0);
    await expect(times.getByRole("radio", { name: "11:30" })).toHaveCount(0);
    await booking.getByRole("button", { name: "Cancel" }).click();

    await yogaBlock(page, "0/3 booked").click();
    const detail = page.getByRole("dialog", { name: "Yoga" });
    await detail.getByRole("button", { name: "Cancel class" }).click();
    await expect(detail.getByText("0 clients are in it")).toBeVisible();
    await detail
      .getByRole("group", { name: "Cancel this class?" })
      .getByRole("button", { name: "Cancel class" })
      .click();
    await expect(page.getByText("Class cancelled")).toBeVisible();
    await expect(yogaBlock(page, "0/3 booked")).toHaveCount(0);
    expect(DAY).toBeTruthy();
  });
});
