// Phase 6 end to end: calendar links. From an appointment, "Add to Google Calendar" and a .ics download; in settings,
// a stylist's calendar feed link (made, shown once, renewed, turned off).
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { WEB } from "../support/session";
import { book, DAY, openDay, setup } from "./fixtures";

test.use({ timezoneId: "America/Los_Angeles" });

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test.describe("Calendar links", () => {
  test("an appointment: Add to Google Calendar in the salon's zone, and a .ics download", async ({
    page,
  }) => {
    const s = await setup(page);
    await book(page, s, s.staff.bela, "10:00");
    await openDay(page);
    await page.getByRole("button", { name: /Walk-in, 10:00–10:30 · Cut/ }).click();
    const detail = page.getByRole("dialog", { name: "Walk-in" });
    const links = detail.getByRole("group", { name: "Calendar" });

    const google = links.getByRole("link", { name: "Add to Google Calendar" });
    const href = new URL((await google.getAttribute("href"))!);
    expect(href.host).toBe("calendar.google.com");
    const d = DAY.replace(/-/g, "");
    expect(href.searchParams.get("dates")).toBe(`${d}T100000/${d}T103000`); // the salon's 10:00, not the browser's
    expect(href.searchParams.get("ctz")).toBe("Asia/Kolkata");
    await expect(google).toHaveAttribute("target", "_blank");
    await expect(google).toHaveAttribute("rel", /noopener/);

    const [file] = await Promise.all([
      page.waitForEvent("download"),
      links.getByRole("button", { name: "Download .ics" }).click(),
    ]);
    expect(file.suggestedFilename()).toMatch(/^[A-Z0-9-]+\.ics$/);
    const ics = await readFile((await file.path())!, "utf8");
    expect(ics).toContain("BEGIN:VCALENDAR");
    expect(ics).toContain("SUMMARY:Cut at ");
    expect(ics).toContain("DESCRIPTION:With Bela\\nBooking ");
  });

  test("a stylist's feed: made and shown once, a new link replaces it, turned off", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: WEB });
    const s = await setup(page);
    await book(page, s, s.staff.asha, "11:00");
    await page.goto(`${WEB}/settings/staff`);
    await page.getByRole("button", { name: "Calendars for Asha" }).click();
    const dialog = page.getByRole("dialog", { name: "Calendars for Asha" });
    await expect(dialog.getByText("The feed is off.")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Turn off" })).toHaveCount(0);

    await dialog.getByRole("button", { name: "Make link" }).click();
    const field = dialog.getByLabel("Feed link");
    await expect(field).toHaveValue(/\/api\/v1\/ics\/[A-Za-z0-9_-]{43}\.ics$/);
    const first = await field.inputValue();
    await dialog.getByRole("button", { name: "Copy link" }).click();
    await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(first);
    const feed = await page.request.get(first);
    expect(feed.status()).toBe(200);
    expect(feed.headers()["content-type"]).toBe("text/calendar; charset=utf-8");
    expect(await feed.text()).toContain("SUMMARY:Cut");

    // closed and opened again: the link isn't shown any more, only that the feed is on
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Calendars for Asha" }).click();
    await expect(dialog.getByText(/The feed is on/)).toBeVisible();
    await expect(dialog.getByLabel("Feed link")).toHaveCount(0);

    await dialog.getByRole("button", { name: "New link" }).click();
    const second = await dialog.getByLabel("Feed link").inputValue();
    expect(second).not.toBe(first);
    expect((await page.request.get(first)).status()).toBe(404);
    expect((await page.request.get(second)).status()).toBe(200);

    await dialog.getByRole("button", { name: "Turn off" }).click();
    await expect(
      dialog.getByText("Calendars subscribed to this link will stop getting updates."),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Yes, turn it off" }).click();
    await expect(dialog.getByText("The feed is off.")).toBeVisible();
    await expect(dialog.getByLabel("Feed link")).toHaveCount(0);
    expect((await page.request.get(second)).status()).toBe(404);
  });
  test("Google Calendar: not set up on this server, so connecting is off; the outcome of Google's consent page is shown", async ({
    page,
  }) => {
    const s = await setup(page);
    await page.goto(`${WEB}/settings/staff`);
    await page.getByRole("button", { name: "Calendars for Asha" }).click();
    const google = page
      .getByRole("dialog", { name: "Calendars for Asha" })
      .getByRole("region", { name: "Google Calendar" });
    await expect(
      google.getByText("Google Calendar isn't set up on this server yet."),
    ).toBeVisible();
    await expect(google.getByRole("button", { name: "Connect Google Calendar" })).toBeDisabled();
    await page.keyboard.press("Escape");

    // what Google's redirect back lands on
    await page.goto(`${WEB}/settings/staff?gcal=connected&staff=${s.staff.asha}`);
    await expect(
      page.getByText("Google Calendar connected for Asha. Bookings will show there in a minute."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Dismiss" }).click();
    await expect(page.getByText(/Google Calendar connected/)).toHaveCount(0);
    await expect(page).toHaveURL(`${WEB}/settings/staff`);
    await page.goto(`${WEB}/settings/staff?gcal=denied&staff=${s.staff.asha}`);
    await expect(page.getByRole("alert")).toContainText("access to the calendar wasn't allowed");
    await page.goto(`${WEB}/settings/staff?gcal=made-up`);
    await expect(page.getByTestId("staff-row")).toHaveCount(2);
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
});
