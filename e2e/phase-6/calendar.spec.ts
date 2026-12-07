// Phase 6 end to end: the calendar (day, staff, week, month and list views), booking from it, the status buttons,
// "slot taken" when someone else books first, and live updates, against the production builds.
import { expect, type Page, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

// The browser is in Los Angeles, the salon in India: every time on screen must be the salon's.
test.use({ timezoneId: "America/Los_Angeles" });

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

/** A Tuesday at least two days ahead (new salons open Monday–Saturday 10:00–20:00). */
function nextTuesday(): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 2);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const DAY = nextTuesday();
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00+05:30`).toISOString();

interface Setup {
  token: string;
  staff: { asha: string; bela: string };
  cut: string;
}

async function post<T = { id: string }>(
  page: Page,
  token: string,
  path: string,
  data: unknown,
  method = "post",
): Promise<T> {
  const r = await page.request.fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, origin: WEB },
    data,
  });
  expect(r.ok(), `${path}: ${await r.text()}`).toBeTruthy();
  return (await r.json()) as T;
}

/** A salon with two stylists who both do a 30-minute cut. */
async function setup(page: Page): Promise<Setup> {
  const { token } = await registerOwner(page);
  const cut = (await post(page, token, "/services", { name: "Cut", durationMin: 30, price: "500" }))
    .id;
  const asha = (await post(page, token, "/staff", { name: "Asha" })).id;
  const bela = (await post(page, token, "/staff", { name: "Bela" })).id;
  for (const id of [asha, bela])
    await post(page, token, `/staff/${id}/services`, { services: [{ serviceId: cut }] }, "put");
  return { token, staff: { asha, bela }, cut };
}

const book = (page: Page, s: Setup, staffId: string, hhmm: string) =>
  post<{ id: string }>(page, s.token, "/appointments", {
    serviceIds: [s.cut],
    staffId,
    startsAt: at(hhmm),
  });

async function openDay(page: Page) {
  await page.goto(`${WEB}/calendar/${DAY}`);
  await expect(page.locator('main[data-view="calendar"]')).toBeVisible();
  await expect(page.getByRole("heading", { name: "Calendar", level: 1 })).toBeVisible();
}

test.describe("Calendar", () => {
  test("book from the calendar, then walk the appointment through its statuses", async ({
    page,
  }) => {
    const s = await setup(page);
    await openDay(page);
    await page.getByRole("button", { name: "New appointment" }).click();
    const dialog = page.getByRole("dialog", { name: "New appointment" });
    await expect(dialog.getByText("Add a service to see the free times.")).toBeVisible();
    await dialog.getByLabel("Add a service").selectOption({ label: "Cut · 30 min" });
    await dialog.getByLabel("Stylist").selectOption({ label: "Asha" });
    const times = dialog.getByRole("radiogroup", { name: "Free times" });
    // the salon's 10:00, though it is 20:30 the evening before in the browser's zone
    await times.getByRole("radio", { name: "10:00" }).click();
    await dialog.getByRole("button", { name: "Book" }).click();
    await expect(page.getByText("Appointment booked")).toBeVisible();
    await expect(dialog).toBeHidden();

    const block = page.getByRole("button", { name: /Walk-in, 10:00–10:30 · Cut, Confirmed/ });
    await expect(block).toBeVisible();
    await block.click();
    const detail = page.getByRole("dialog", { name: "Walk-in" });
    await expect(detail.getByText("Confirmed", { exact: true })).toBeVisible();
    await expect(detail.getByRole("button", { name: "No-show" })).toHaveCount(0); // not before the time
    await detail.getByRole("button", { name: "Check in" }).click();
    await expect(detail.getByText("Checked in", { exact: true })).toBeVisible();
    await detail.getByRole("button", { name: "Start" }).click();
    await detail.getByRole("button", { name: "Complete" }).click();
    await expect(
      detail.getByText("This appointment is closed: its status can't change any more."),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("button", { name: /Walk-in, 10:00–10:30 · Cut, Completed/ }),
    ).toBeVisible();
    expect(s.staff.asha).toBeTruthy();
  });

  test("someone else takes the time first: the slots reload and the receptionist picks again", async ({
    page,
  }) => {
    const s = await setup(page);
    await openDay(page);
    await page.getByRole("button", { name: "New appointment" }).click();
    const dialog = page.getByRole("dialog", { name: "New appointment" });
    await dialog.getByLabel("Add a service").selectOption({ label: "Cut · 30 min" });
    await dialog.getByLabel("Stylist").selectOption({ label: "Asha" });
    await dialog.getByRole("radio", { name: "11:00" }).click();
    // meanwhile, on another device…
    await book(page, s, s.staff.asha, "11:00");
    await dialog.getByRole("button", { name: "Book" }).click();
    await expect(
      dialog.getByText("Someone just booked that time. Here are the times still free."),
    ).toBeVisible();
    await expect(dialog.getByRole("radio", { name: "11:00" })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Book" })).toBeDisabled();
    await dialog.getByRole("radio", { name: "11:30" }).click();
    await dialog.getByRole("button", { name: "Book" }).click();
    await expect(page.getByText("Appointment booked")).toBeVisible();
  });

  test("cancel with a reason; cancelled ones hide unless asked for", async ({ page }) => {
    const s = await setup(page);
    await book(page, s, s.staff.bela, "12:00");
    await openDay(page);
    await page.getByRole("button", { name: /Walk-in, 12:00–12:30/ }).click();
    const detail = page.getByRole("dialog", { name: "Walk-in" });
    await detail.getByRole("button", { name: "Cancel appointment" }).click();
    await detail.getByLabel("Reason (optional)").fill("Client is unwell");
    await detail.getByRole("button", { name: "Keep it" }).click();
    await expect(detail.getByText("Confirmed", { exact: true })).toBeVisible();
    await detail.getByRole("button", { name: "Cancel appointment" }).click();
    await detail.getByLabel("Reason (optional)").fill("Client is unwell");
    await detail.getByRole("button", { name: "Cancel appointment" }).click();
    await expect(page.getByText("Appointment cancelled")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: /Walk-in, 12:00–12:30/ })).toHaveCount(0);
    await page.getByLabel("Show cancelled").check();
    await expect(
      page.getByRole("button", { name: /Walk-in, 12:00–12:30 · Cut, Cancelled/ }),
    ).toBeVisible();
  });

  test("staff, week, month and list views show the same bookings", async ({ page }) => {
    const s = await setup(page);
    await book(page, s, s.staff.asha, "10:00");
    await book(page, s, s.staff.bela, "15:30");
    await openDay(page);
    const views = page.getByRole("tablist", { name: "Calendar view" });

    await views.getByRole("tab", { name: "Staff" }).click();
    await expect(
      page.getByTestId(`col-${s.staff.asha}`).getByRole("button", { name: /10:00–10:30/ }),
    ).toBeVisible();
    await expect(
      page.getByTestId(`col-${s.staff.bela}`).getByRole("button", { name: /15:30–16:00/ }),
    ).toBeVisible();
    await expect(page.getByTestId(`col-${s.staff.asha}`).getByRole("button")).toHaveCount(1);

    await views.getByRole("tab", { name: "Week" }).click();
    await expect(page.getByTestId(`col-${DAY}`).getByRole("button")).toHaveCount(2);

    await views.getByRole("tab", { name: "Month" }).click();
    await expect(page.getByRole("button", { name: /10:00 Cut/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /, 2 appointments$/ })).toBeVisible();

    await views.getByRole("tab", { name: "List" }).click();
    await expect(
      page.getByRole("button", { name: /Walk-in 10:00–10:30 · Cut · Asha/ }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Walk-in 15:30–16:00 · Cut · Bela/ }),
    ).toBeVisible();

    // clicking a day in the month opens it
    await views.getByRole("tab", { name: "Month" }).click();
    await page.getByRole("button", { name: /, 2 appointments$/ }).click();
    await expect(views.getByRole("tab", { name: "Day" })).toHaveAttribute("aria-selected", "true");
  });

  test("a booking made elsewhere appears without a reload; clicking empty time starts a booking there", async ({
    page,
  }) => {
    const s = await setup(page);
    await openDay(page);
    await expect(page.getByRole("button", { name: /Walk-in, 14:00–14:30/ })).toHaveCount(0);
    await book(page, s, s.staff.asha, "14:00");
    await expect(page.getByRole("button", { name: /Walk-in, 14:00–14:30/ })).toBeVisible({
      timeout: 10_000,
    });

    await page
      .getByRole("tablist", { name: "Calendar view" })
      .getByRole("tab", { name: "Staff" })
      .click();
    const col = page.getByTestId(`col-${s.staff.bela}`);
    const box = (await col.boundingBox())!;
    // 08:00 is the top of the grid at 80 px an hour: 16:00 is 8 hours down
    await col.click({ position: { x: box.width / 2, y: 8 * 80 + 5 } });
    const dialog = page.getByRole("dialog", { name: "New appointment" });
    await expect(dialog.getByLabel("Stylist")).toHaveValue(s.staff.bela);
    await dialog.getByLabel("Add a service").selectOption({ label: "Cut · 30 min" });
    await expect(dialog.getByRole("radio", { name: "16:00" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  test("a closed day says so", async ({ page }) => {
    await setup(page);
    const sunday = new Date(`${DAY}T12:00:00Z`);
    sunday.setUTCDate(sunday.getUTCDate() + 5);
    await page.goto(`${WEB}/calendar/${sunday.toISOString().slice(0, 10)}`);
    await page.getByRole("button", { name: "New appointment" }).click();
    const dialog = page.getByRole("dialog", { name: "New appointment" });
    await dialog.getByLabel("Add a service").selectOption({ label: "Cut · 30 min" });
    await expect(dialog.getByText("The salon is closed that day.")).toBeVisible();
  });
});
