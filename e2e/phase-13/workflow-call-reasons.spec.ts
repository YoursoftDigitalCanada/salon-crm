// Phase 13 web support for the calling back end: the workflow builder offers an AI call only for the reasons its
// trigger allows (@salon/shared CALL_REASON_TRIGGERS), and swaps a reason the new trigger can't follow; the three call
// messages (missed_call, call_voicemail, call_follow_up) have their names on the Templates page and in the message log.
import { expect, test } from "@playwright/test";
import { sql } from "../support/db";
import { registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const call = (reason: string) => `AI call: ${reason}`;

test("the AI call step offers only the reasons the trigger allows, and a trigger change swaps one it can't follow", async ({ page }) => {
  await registerOwner(page);
  await page.goto(`${WEB}/workflows`);
  await page.getByRole("button", { name: "Create workflow" }).click();
  const dialog = page.getByRole("dialog");
  const reason = dialog.getByLabel("Why the AI calls");

  // After a visit (the default trigger): the visit's own reasons and the general ones; it starts on feedback.
  await dialog.getByRole("button", { name: "AI call" }).click();
  await expect(reason.locator("option")).toHaveText([
    call("ask how the visit went"),
    call("follow up on their enquiry"),
    call("remind them of a payment"),
    call("share the salon's news or offer"),
    call("check in with them"),
  ]);
  await expect(reason).toHaveValue("feedback");
  await reason.selectOption("payment_due");

  // A birthday can't follow up a payment: the step becomes the birthday call, and only birthday and general reasons remain.
  await dialog.getByRole("radio", { name: "It's the client's birthday" }).click();
  await expect(reason).toHaveValue("birthday");
  await expect(reason.locator("option")).toHaveText([call("follow up on their enquiry"), call("wish them a happy birthday"), call("share the salon's news or offer"), call("check in with them")]);
  await expect(dialog.locator(".wb-preview")).toContainText("AI call: wish them a happy birthday");

  // A general reason stays when the trigger changes.
  await reason.selectOption("campaign");
  await dialog.getByRole("radio", { name: "A service is due again" }).click();
  await expect(reason).toHaveValue("campaign");
  await expect(reason.locator("option")).toHaveText([call("book the next visit"), call("follow up on their enquiry"), call("share the salon's news or offer"), call("check in with them")]);
  // Reasons the system queues by itself are never offered under these triggers (no_show only under "no-show").
  for (const r of ["reminder", "no_show", "waitlist_offer", "missed_call_callback", "staff_absence_reschedule"]) await expect(reason.locator(`option[value="${r}"]`)).toHaveCount(0);
});

test("the call messages are named on the Templates page and in the message log", async ({ page }) => {
  const owner = await registerOwner(page);
  await page.goto(`${WEB}/workflows/templates`);
  const clients = page.getByRole("region", { name: "To clients" });
  for (const [event, name] of [["missed_call", "Missed call"], ["call_voicemail", "Voicemail left"], ["call_follow_up", "Call follow-up"]]) {
    await expect(clients.getByTestId(`template-${event}`)).toContainText(name);
  }

  await sql(
    "INSERT INTO notification_log (tenant_id, event, channel, recipient, status, dedupe_key, body) VALUES ($1, 'missed_call', 'sms', '+14165550199', 'failed', $2, 'Sorry we missed your call.'), ($1, 'call_voicemail', 'sms', '+14165550199', 'failed', $3, 'We tried to call you.'), ($1, 'call_follow_up', 'sms', '+14165550199', 'failed', $4, 'Following up.')",
    [owner.tenantId, `e2e-mc-${owner.tenantId}`, `e2e-vm-${owner.tenantId}`, `e2e-fu-${owner.tenantId}`],
  );
  await page.goto(`${WEB}/workflows/log`);
  const rows = page.getByTestId("log-row");
  await expect(rows).toHaveCount(3);
  for (const name of ["Missed call", "Voicemail left", "Call follow-up"]) await expect(rows.filter({ hasText: name })).toHaveCount(1);
  await expect(rows.filter({ hasText: "missed_call" })).toHaveCount(0);
});
