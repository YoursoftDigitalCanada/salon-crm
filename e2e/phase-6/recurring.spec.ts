// Phase 6 end to end: repeating appointments, the dates a series had to skip, and cancelling the rest of a series.
import { expect, type Page, test } from "@playwright/test";
import { WEB } from "../support/session";
import { at, book, DAY, openDay, post, setup, type Setup } from "./fixtures";

test.use({ timezoneId: "America/Los_Angeles" });

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const plus = (n: number) => {
  const d = new Date(`${DAY}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const atOn = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`).toISOString();

async function openDate(page: Page, date: string) {
  await page.goto(`${WEB}/calendar/${date}`);
  await expect(page.getByRole("heading", { name: "Calendar", level: 1 })).toBeVisible();
}

async function startSeries(page: Page, times: string) {
  await page.getByRole("button", { name: "New appointment" }).click();
  const dialog = page.getByRole("dialog", { name: "New appointment" });
  await dialog.getByLabel("Add a service").selectOption({ label: "Cut · 30 min" });
  await dialog.getByLabel("Stylist").selectOption({ label: "Asha" });
  await dialog.getByRole("radio", { name: "10:00" }).click();
  await dialog.getByLabel("Repeat").selectOption({ label: "Every week" });
  await dialog.getByLabel("How many times").fill(times);
  await dialog.getByRole("button", { name: "Book" }).click();
  return dialog;
}

const series = (page: Page, s: Setup, count: number) =>
  post<{ id: string; series: { booked: { id: string }[] } }>(page, s.token, "/appointments", {
    serviceIds: [s.cut],
    staffId: s.staff.asha,
    startsAt: at("10:00"),
    repeat: { every: 1, unit: "week", count },
  });

test.describe("Repeating appointments", () => {
  test("book every week three times: each week has it, marked as repeating", async ({ page }) => {
    await setup(page);
    await openDay(page);
    const dialog = await startSeries(page, "3");
    await expect(page.getByText("Booked 3 of 3")).toBeVisible();
    await expect(dialog).toBeHidden();
    for (const n of [7, 14]) {
      await openDate(page, plus(n));
      await expect(page.getByRole("button", { name: /Walk-in, 10:00–10:30 · Cut/ })).toBeVisible();
    }
    await page.getByRole("button", { name: /Walk-in, 10:00–10:30/ }).click();
    await expect(page.getByRole("dialog", { name: "Walk-in" }).getByText("Repeats")).toBeVisible();
  });

  test("a week that isn't free is skipped, and the form says which", async ({ page }) => {
    const s = await setup(page);
    await post(page, s.token, "/appointments", {
      serviceIds: [s.cut],
      staffId: s.staff.asha,
      startsAt: atOn(plus(7), "10:00"),
    });
    await openDay(page);
    await startSeries(page, "3");
    const result = page.getByRole("dialog", { name: "1 date couldn't be booked" });
    await expect(result.getByText("2 of 3 appointments booked")).toBeVisible();
    const list = result.getByRole("list", { name: "Dates not booked" });
    await expect(list.getByRole("listitem")).toHaveCount(1);
    await expect(list.getByText("Not free then")).toBeVisible();
    await result.getByRole("button", { name: "Done" }).click();
    await expect(result).toBeHidden();
    await openDate(page, plus(14));
    await expect(page.getByRole("button", { name: /Walk-in, 10:00–10:30/ })).toBeVisible();
  });

  test("cancel this one and the later ones; the earlier one stays", async ({ page }) => {
    const s = await setup(page);
    await series(page, s, 3);
    await openDate(page, plus(7));
    await page.getByRole("button", { name: /Walk-in, 10:00–10:30/ }).click();
    const detail = page.getByRole("dialog", { name: "Walk-in" });
    await detail.getByRole("button", { name: "Cancel appointment" }).click();
    await detail.getByLabel("This one and the later ones").check();
    await detail.getByRole("button", { name: "Cancel appointment" }).click();
    await expect(page.getByText("Cancelled, with 1 later one")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: /Walk-in, 10:00–10:30/ })).toHaveCount(0);
    await openDate(page, plus(14));
    await expect(page.getByRole("button", { name: /Walk-in, 10:00–10:30/ })).toHaveCount(0);
    await openDate(page, DAY);
    await expect(
      page.getByRole("button", { name: /Walk-in, 10:00–10:30 · Cut, Confirmed/ }),
    ).toBeVisible();
  });

  test("a one-off appointment offers no series choice", async ({ page }) => {
    const s = await setup(page);
    await book(page, s, s.staff.asha, "12:00");
    await openDay(page);
    await page.getByRole("button", { name: /Walk-in, 12:00–12:30/ }).click();
    const detail = page.getByRole("dialog", { name: "Walk-in" });
    await detail.getByRole("button", { name: "Cancel appointment" }).click();
    await expect(detail.getByLabel("This one and the later ones")).toHaveCount(0);
  });
});
