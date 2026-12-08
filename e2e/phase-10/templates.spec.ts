// Phase 10 message templates (PLAN.md §2I "templates per event/channel/locale", review log #42): the owner opens
// Automations → Templates, sees the defaults for texts in English, writes the salon's own 24h reminder (a word the
// event doesn't have is refused under the field; a word clicked in goes where the cursor is; the preview fills in the
// salon's name), finds French and email untouched, then goes back to the default.
import { expect, test } from "@playwright/test";
import { registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("write the salon's own reminder text, with checked words and a preview, then go back to the default", async ({ page }) => {
  await registerOwner(page, { timezone: "America/Toronto" });
  await page.goto(`${WEB}/workflows`);
  await page.getByRole("tab", { name: "Templates" }).click();
  await expect(page).toHaveURL(`${WEB}/workflows/templates`);
  await expect(page.getByRole("region", { name: "To clients" }).getByRole("listitem")).toHaveCount(13);
  await expect(page.getByRole("region", { name: "To your team" }).getByRole("listitem")).toHaveCount(2);
  const row = page.getByTestId("template-reminder_24h");
  await expect(row).toContainText("Default");
  await expect(row).toContainText("just a friendly reminder about your appointment tomorrow");

  await row.getByRole("button", { name: "Edit Reminder, a day before" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Text, English");
  const body = dialog.getByLabel("Message");
  await body.fill("Hi {{first_name}}, see you on {{day}} at {{time}}");
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog.getByText("This isn't a word this message can use: day")).toBeVisible();

  // Put {{date}} in by clicking it, where "{{day}}" was.
  await body.fill("Hi {{first_name}}, see you on  at {{time}} at {{salon}}.");
  await body.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(30, 30));
  await dialog.getByRole("button", { name: "{{date}}" }).click();
  await expect(body).toHaveValue("Hi {{first_name}}, see you on {{date}} at {{time}} at {{salon}}.");
  const preview = dialog.getByTestId("template-preview");
  await expect(preview).toContainText(/^Hi Maya, see you on .+ at 10:00.* at .+\.$/);
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Reminder, a day before saved")).toBeVisible();
  await expect(row).toContainText("Your own");
  await expect(row).toContainText("Hi {{first_name}}, see you on {{date}}");

  // Only texts in English changed.
  await page.getByLabel("Language").selectOption("fr");
  await expect(row).toContainText("Default");
  await expect(row).toContainText("petit rappel");
  await page.getByLabel("Language").selectOption("en");
  await page.getByLabel("Channel").selectOption("email");
  await expect(row).toContainText("Default");
  await expect(row).toContainText("Reminder: {{service}} tomorrow at {{time}}");
  await page.getByLabel("Channel").selectOption("sms");

  // Back to the default: asked first.
  await row.getByRole("button", { name: "Edit Reminder, a day before" }).click();
  await dialog.getByRole("button", { name: "Use the default" }).click();
  await expect(page.getByRole("dialog").filter({ hasText: "Use the default for Reminder, a day before?" })).toBeVisible();
  await page.getByRole("dialog").filter({ hasText: "Use the default for Reminder, a day before?" }).getByRole("button", { name: "Use the default" }).click();
  await expect(row).toContainText("Default");
  await expect(row).toContainText("just a friendly reminder");
});
