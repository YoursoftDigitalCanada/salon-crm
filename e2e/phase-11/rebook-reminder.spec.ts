// Phase 11 rebooking nudge (PLAN.md §2I "Rebooking nudges"; review log #66): the owner sets "Remind to rebook after
// (days)" on a service and turns on the ready-made "Time to rebook" workflow. A client had that service 28 days ago and
// has nothing booked: the daily scan (from 09:00 in the salon's time zone; run here through the dev endpoint) sends
// "it's been 28 days since your Cut with Asha", and the run log shows it. The builder only offers the reminder with its
// own trigger.
import { expect, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, WEB } from "../support/session";
import { at, call, phone, salon } from "../phase-7/fixtures";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

/** The instant of a local time in the salon's zone (India in these fixtures) on a day. */
const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

test("a service's rebooking interval passes: the client is asked to book again", async ({ page, request }) => {
  const s = await salon(page, "Rebook Salon");

  // The service's interval, set in Settings → Services.
  await page.goto(`${WEB}/settings/services`);
  const row = page.getByTestId("service-row").filter({ hasText: "Cut" }).first();
  await row.getByRole("button", { name: /^Edit Cut/ }).click();
  const form = page.getByRole("form", { name: /^Edit Cut/ });
  await form.getByLabel("Remind to rebook after (days)").fill("28");
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(form).toBeHidden();

  // The ready-made workflow, switched on.
  await page.goto(`${WEB}/workflows`);
  const card = page.getByRole("region", { name: "Time to rebook" });
  await expect(card).toContainText("A service is due again");
  await expect(card).toContainText("Send: Time to rebook");
  await page.getByRole("switch", { name: "Turn on Time to rebook" }).click();
  await expect(page.getByRole("switch", { name: "Turn off Time to rebook" })).toHaveAttribute("aria-checked", "true");

  // A Cut finished 28 days before "today" (moved back after finishing it).
  const client = await call(page, s.token, "/clients", { firstName: "Ravi", lastName: "Menon", phone: `+91${phone()}` });
  const appt = await call(page, s.token, "/appointments", { serviceIds: [s.cut], staffId: s.asha, startsAt: at("10:00"), clientId: client.id });
  await call(page, s.token, `/appointments/${appt.id}/complete`, {});
  const today = new Date().toISOString().slice(0, 10);
  const visit = ist(shift(today, -28), "18:00");
  await sql("UPDATE appointments SET starts_at = $2, ends_at = $3 WHERE id = $1", [appt.id, visit, new Date(visit.getTime() + 1_800_000)]);
  await sql("UPDATE clients SET last_visit_at = $2 WHERE id = $1", [client.id, visit]);

  // The daily scan at 11:00 in the salon's zone.
  expect((await request.post(`${API}/dev/workflows/daily`, { data: { at: ist(today, "11:00").toISOString() } })).status()).toBe(200);
  const [m] = await sql<{ channel: string; body: string }>("SELECT channel, body FROM notification_log WHERE client_id = $1 AND event = 'rebook_due'", [client.id]);
  expect(m!.channel).toBe("sms");
  expect(m!.body).toMatch(/^Hi Ravi, it's been 28 days since your Cut with Asha\. Ready for the next one\?/);

  await page.getByRole("button", { name: "Actions for Time to rebook" }).click();
  await page.getByRole("menuitem", { name: "Run log" }).click();
  const run = page.getByRole("dialog").getByTestId("wf-run");
  await expect(run).toContainText("Ravi Menon");
  await expect(run).toContainText("Send: Time to rebook: sent by Text");
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).first().click();

  // The builder: the reminder comes only with its trigger, and goes back when the trigger changes.
  await page.getByRole("button", { name: "Create workflow" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Message").locator("option", { hasText: "Time to rebook" })).toHaveCount(0);
  await dialog.getByRole("radio", { name: "A service is due again" }).click();
  await expect(dialog.getByLabel("Message")).toHaveValue("rebook_due");
  await expect(dialog.getByText("when a service's rebooking interval (set on the service) has passed")).toBeVisible();
  await dialog.getByRole("radio", { name: "It's the client's birthday" }).click();
  await expect(dialog.getByLabel("Message")).toHaveValue("birthday");
});
