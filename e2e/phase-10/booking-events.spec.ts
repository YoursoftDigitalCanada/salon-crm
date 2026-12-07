// Phase 10 booking events (PLAN.md §2I "Events", review log #43): a booking made at the desk for a client with an
// email and a mobile number sends the confirmation both ways; the owner sees them sent in Automations → Message log,
// and a cancellation adds the cancelled messages.
import { expect, test } from "@playwright/test";
import { at, post, setup } from "../phase-6/fixtures";
import { uniqueEmail, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("a booking and its cancellation reach the client by email and text, as the message log shows", async ({ page }) => {
  const s = await setup(page);
  const email = uniqueEmail("maya");
  const client = await post(page, s.token, "/clients", { firstName: "Maya", lastName: "Patel", email, phone: "+14165550177" });
  const { id } = await post(page, s.token, "/appointments", { serviceIds: [s.cut], staffId: s.staff.asha, startsAt: at("10:00"), clientId: client.id });

  await page.goto(`${WEB}/workflows/log`);
  const rows = page.getByTestId("log-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: email })).toContainText("Booking confirmed");
  await expect(rows.filter({ hasText: "+14165550177" })).toContainText("Booking confirmed");
  await expect(rows.filter({ hasText: "Failed" })).toHaveCount(0);
  await expect(rows.filter({ hasText: "Sent" })).toHaveCount(2);

  // Cancelled at the desk: two more, live.
  await post(page, s.token, `/appointments/${id}/cancel`, {});
  await expect(rows).toHaveCount(4);
  await expect(rows.filter({ hasText: "Booking cancelled" })).toHaveCount(2);
  await page.getByLabel("Channel").selectOption("email");
  await expect(rows).toHaveCount(2);
});
