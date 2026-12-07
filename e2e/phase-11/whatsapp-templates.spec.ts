// Phase 11 Automations → Templates → WhatsApp (PLAN.md review log #55): the owner connects WhatsApp, picks the
// WhatsApp channel, writes the 24h reminder (a text that ends with a word to fill in is refused, as Meta refuses it),
// sends it to Meta with its Confirm / Reschedule / Cancel buttons, and follows the review: rejected with Meta's reason,
// changed and sent again, approved. CHANNELS_MODE=fake plays Meta; /dev/whatsapp/template-review plays its review
// (Meta's signed webhook, through the real path), and the page follows it live.
import { expect, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("send the reminder to Meta as a WhatsApp template and follow the review", async ({ page, request }) => {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  await page.goto(`${WEB}/workflows/templates`);
  await page.getByLabel("Channel").selectOption("whatsapp");
  await expect(page.getByText("Connect your WhatsApp number first.")).toBeVisible();
  await page.getByRole("button", { name: "Go to Channels" }).click();
  await page.getByRole("button", { name: "Connect WhatsApp" }).click();
  await expect(page.getByTestId("channel-whatsapp")).toContainText("Connected");
  const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: { authorization: `Bearer ${o.token}` } })).json()) as { account: { wabaId: string } };

  await page.goto(`${WEB}/workflows/templates`);
  await page.getByLabel("Channel").selectOption("whatsapp");
  const row = page.getByTestId("wa-template-reminder_24h");
  await expect(row).toContainText("Not sent to Meta");
  await expect(row).toContainText("just a friendly reminder about your appointment tomorrow");
  await row.getByRole("button", { name: "Edit Reminder, a day before" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("WhatsApp, English");
  await expect(dialog.getByRole("group", { name: "Reply buttons" })).toContainText("ConfirmRescheduleCancel");

  // Meta refuses a text that ends with a word to fill in: refused here, under the field.
  const body = dialog.getByLabel("Message");
  await body.fill("Hi {{first_name}}, see you tomorrow at {{time}}");
  await dialog.getByRole("button", { name: "Save draft" }).click();
  await expect(dialog.getByText("WhatsApp doesn't accept a message that starts or ends with a word to fill in")).toBeVisible();
  await body.fill("Hi {{first_name}}, see you tomorrow at {{time}}!");
  await dialog.getByRole("button", { name: "Send to Meta" }).click();
  await expect(page.getByText("Reminder, a day before sent to Meta for review")).toBeVisible();
  await expect(row).toContainText("In review");
  await expect(row).toContainText("Hi {{first_name}}, see you tomorrow at {{time}}!");

  // Meta rejects it: the page follows (its webhook) and shows why.
  const review = (event: string, reason?: string) =>
    request.post(`${API}/dev/whatsapp/template-review`, { data: { wabaId: acct.account.wabaId, name: "reminder_24h_v1", language: "en", event, ...(reason ? { reason } : {}) } });
  expect((await review("REJECTED", "INVALID_FORMAT")).status()).toBe(200);
  await expect(row).toContainText("Rejected");
  await expect(row).toContainText("Meta's reason: INVALID_FORMAT");

  // Changed and sent again; then approved.
  await row.getByRole("button", { name: "Edit Reminder, a day before" }).click();
  await body.fill("Hi {{first_name}}, see you tomorrow at {{time}} at {{salon}}.");
  await dialog.getByRole("button", { name: "Send the change to Meta" }).click();
  await expect(row).toContainText("In review");
  await expect(row).not.toContainText("Meta's reason");
  expect((await review("APPROVED")).status()).toBe(200);
  await expect(row).toContainText("Approved");

  // "Check with Meta" agrees: nothing new.
  await page.getByRole("button", { name: "Check with Meta" }).click();
  await expect(page.getByText("Checked with Meta: 0 changes")).toBeVisible();
});
