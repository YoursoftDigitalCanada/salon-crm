// Phase 6 end to end: drag an appointment to another time, day or stylist, stretch it, and what happens when the
// drop lands on someone's time off or on another booking.
import { expect, type Locator, type Page, test } from "@playwright/test";
import { at, book, openDay, post, setup } from "./fixtures";

test.use({ timezoneId: "America/Los_Angeles" });

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const HOUR = 80; // px an hour in the time grid

/** Press on a block (or its resize edge), move in small steps like a hand would, and let go. */
async function dragBy(
  page: Page,
  target: Locator,
  dx: number,
  dy: number,
  from: "top" | "bottom" = "top",
) {
  // the blocks pop in: measure once they have settled
  await target.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const b = (await target.boundingBox())!;
  const x = b.x + b.width / 2;
  const y = from === "top" ? b.y + 8 : b.y + b.height - 3;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 10 });
  await page.mouse.up();
}

const block = (page: Page, name: RegExp) => page.getByRole("button", { name });
const views = (page: Page) => page.getByRole("tablist", { name: "Calendar view" });

test.describe("Drag and drop", () => {
  test("drag to a later time: it moves, stays moved after a reload, and the old time is free", async ({
    page,
  }) => {
    const s = await setup(page);
    await book(page, s, s.staff.asha, "10:00");
    await openDay(page);
    await dragBy(page, block(page, /Walk-in, 10:00–10:30/), 0, 2 * HOUR);
    await expect(page.getByText("Appointment moved")).toBeVisible();
    await expect(block(page, /Walk-in, 12:00–12:30 · Cut/)).toBeVisible();
    await expect(block(page, /Walk-in, 10:00–10:30/)).toHaveCount(0);
    await page.reload();
    await expect(block(page, /Walk-in, 12:00–12:30 · Cut/)).toBeVisible();
    // a plain click still opens it
    await block(page, /Walk-in, 12:00–12:30/).click();
    await expect(page.getByRole("dialog", { name: "Walk-in" })).toBeVisible();
  });

  test("drop on another stylist's column hands it over", async ({ page }) => {
    const s = await setup(page);
    await book(page, s, s.staff.asha, "11:00");
    await openDay(page);
    await views(page).getByRole("tab", { name: "Staff" }).click();
    const asha = page.getByTestId(`col-${s.staff.asha}`);
    const bela = page.getByTestId(`col-${s.staff.bela}`);
    const from = (await asha.boundingBox())!;
    const to = (await bela.boundingBox())!;
    await dragBy(page, asha.getByRole("button", { name: /11:00–11:30/ }), to.x - from.x, 0);
    await expect(page.getByText("Appointment moved")).toBeVisible();
    await expect(bela.getByRole("button", { name: /11:00–11:30/ })).toBeVisible();
    await expect(asha.getByRole("button")).toHaveCount(0);
  });

  test("drag the bottom edge to make it longer", async ({ page }) => {
    const s = await setup(page);
    await book(page, s, s.staff.asha, "10:00");
    await openDay(page);
    await dragBy(page, block(page, /Walk-in, 10:00–10:30/), 0, HOUR / 2, "bottom");
    await expect(page.getByText("Length changed")).toBeVisible();
    await expect(block(page, /Walk-in, 10:00–11:00 · Cut/)).toBeVisible();
  });

  test("on the stylist's time off it asks first; keep leaves it, move anyway moves it", async ({
    page,
  }) => {
    const s = await setup(page);
    await book(page, s, s.staff.asha, "10:00");
    await post(page, s.token, `/staff/${s.staff.asha}/time-off`, {
      startsAt: at("11:00"),
      endsAt: at("12:00"),
      reason: "Training",
    });
    await openDay(page);
    await dragBy(page, block(page, /Walk-in, 10:00–10:30/), 0, HOUR);
    const ask = page.getByRole("dialog", { name: "Move it anyway?" });
    await expect(ask.getByText("Asha is off then.")).toBeVisible();
    await ask.getByRole("button", { name: "Keep it where it was" }).click();
    await expect(ask).toBeHidden();
    await expect(block(page, /Walk-in, 10:00–10:30/)).toBeVisible();

    await dragBy(page, block(page, /Walk-in, 10:00–10:30/), 0, HOUR);
    await page
      .getByRole("dialog", { name: "Move it anyway?" })
      .getByRole("button", { name: "Move anyway" })
      .click();
    await expect(block(page, /Walk-in, 11:00–11:30/)).toBeVisible();
  });

  test("onto another booking: refused, and it stays where it was", async ({ page }) => {
    const s = await setup(page);
    await book(page, s, s.staff.asha, "10:00");
    await book(page, s, s.staff.asha, "13:00");
    await openDay(page);
    await views(page).getByRole("tab", { name: "Staff" }).click();
    const asha = page.getByTestId(`col-${s.staff.asha}`);
    await dragBy(page, asha.getByRole("button", { name: /10:00–10:30/ }), 0, 3 * HOUR);
    await expect(page.getByText("That time is taken. Pick another time.")).toBeVisible();
    await expect(asha.getByRole("button", { name: /10:00–10:30/ })).toBeVisible();
    await expect(asha.getByRole("button", { name: /13:00–13:30/ })).toBeVisible();
  });

  test("week view: drag to the next day", async ({ page }) => {
    const s = await setup(page);
    await book(page, s, s.staff.asha, "10:00");
    await openDay(page);
    await views(page).getByRole("tab", { name: "Week" }).click();
    const b = block(page, /Walk-in, 10:00–10:30/);
    const col = (await page
      .getByTestId(/^col-\d{4}-\d{2}-\d{2}$/)
      .first()
      .boundingBox())!;
    await dragBy(page, b, col.width, 0);
    await expect(page.getByText("Appointment moved")).toBeVisible();
    const wednesday = new Date(`${at("10:00").slice(0, 10)}T12:00:00Z`);
    wednesday.setUTCDate(wednesday.getUTCDate() + 1);
    await expect(
      page
        .getByTestId(`col-${wednesday.toISOString().slice(0, 10)}`)
        .getByRole("button", { name: /10:00–10:30/ }),
    ).toBeVisible();
  });

  test("from the keyboard: Alt+↓ moves a quarter hour, Alt+Shift+↓ makes it longer", async ({
    page,
  }) => {
    const s = await setup(page);
    await book(page, s, s.staff.asha, "10:00");
    await openDay(page);
    await block(page, /Walk-in, 10:00–10:30/).focus();
    await page.keyboard.press("Alt+ArrowDown");
    await expect(block(page, /Walk-in, 10:15–10:45/)).toBeVisible();
    await block(page, /Walk-in, 10:15–10:45/).focus();
    await page.keyboard.press("Alt+Shift+ArrowDown");
    await expect(block(page, /Walk-in, 10:15–11:00/)).toBeVisible();
  });

  test("a finished appointment doesn't move", async ({ page }) => {
    const s = await setup(page);
    const a = await book(page, s, s.staff.asha, "10:00");
    await post(page, s.token, `/appointments/${a.id}/complete`, {});
    await openDay(page);
    await dragBy(page, block(page, /Walk-in, 10:00–10:30/), 0, HOUR);
    await expect(block(page, /Walk-in, 10:00–10:30 · Cut, Completed/)).toBeVisible();
    await expect(page.getByText("Appointment moved")).toHaveCount(0);
  });

  test("colour by stylist", async ({ page }) => {
    const s = await setup(page);
    await post(page, s.token, `/staff/${s.staff.bela}`, { color: "#e11d48" }, "patch");
    await book(page, s, s.staff.bela, "10:00");
    await openDay(page);
    await page.getByLabel("Colour by").selectOption({ label: "Colour: stylist" });
    await expect(block(page, /Walk-in, 10:00–10:30/)).toHaveCSS("--tc", "#e11d48");
  });
});
