// Phase 10 campaigns (PLAN.md §2I "Marketing campaigns: pick a segment → template → schedule → delivery/open stats",
// acceptance #9 "a campaign goes to a segment, skipping opted-out clients"; review log #47-48): written in the editor,
// refused while it can't go out, sent to a segment, and its results; scheduled for later and taken back.
import { expect, test } from "@playwright/test";
import { post, setup } from "../phase-6/fixtures";
import { uniqueEmail, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("a campaign to a segment skips the client without consent, goes out, and shows who got it", async ({ page }) => {
  const s = await setup(page);
  const tag = await post(page, s.token, "/tags", { name: "Colour" });
  await post(page, s.token, "/segments", { name: "Colour clients", filter: { tagIds: [tag.id] } });
  await post(page, s.token, "/clients", { firstName: "Asha", lastName: "Rao", email: uniqueEmail("asha"), optInEmail: true, tagIds: [tag.id] });
  await post(page, s.token, "/clients", { firstName: "Ben", lastName: "Fox", email: uniqueEmail("ben"), tagIds: [tag.id] });
  await post(page, s.token, "/clients", { firstName: "Cara", lastName: "Li", email: uniqueEmail("cara"), optInMarketing: true });

  await page.goto(`${WEB}/workflows/campaigns`);
  await expect(page.getByText("No campaigns yet")).toBeVisible();
  await page.getByRole("button", { name: "New campaign" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Spring colour");
  await dialog.getByLabel("Who gets it").selectOption({ label: "Colour clients" });
  await expect(dialog.getByTestId("cp-audience")).toContainText("Goes to 1 of 2 clients");
  await expect(dialog.getByTestId("cp-audience")).toContainText("1 haven't agreed to marketing");
  await dialog.getByLabel("Subject").fill("Spring at {{salon}}");
  await dialog.getByLabel("Message").fill("Hi {{first_name}}, your colour on {{date}}?");
  await dialog.getByRole("button", { name: "Save campaign" }).click();
  await expect(dialog.locator(".field-error")).toContainText("Unknown words: date");
  await dialog.getByLabel("Message").fill("Hi {{first_name}}, 20% off colour this month.");
  await dialog.getByRole("button", { name: "Save campaign" }).click();
  await expect(dialog).toBeHidden();

  const card = page.getByRole("region", { name: "Spring colour" });
  await expect(card).toContainText("Draft");
  await expect(card).toContainText("Email · Colour clients");
  await card.getByRole("button", { name: "Send", exact: true }).click();
  const send = page.getByRole("dialog");
  await send.getByRole("button", { name: "Send to 1 client" }).click();
  await expect(send).toBeHidden();
  await expect(card).toContainText("Sent", { timeout: 15_000 });
  const stats = card.getByTestId("cp-stats");
  await expect(stats).toContainText(/Sent\s*1/, { timeout: 15_000 });
  await expect(stats).toContainText(/Skipped\s*1/);
  await expect(page.getByTestId("cp-sent")).toContainText("1");

  await card.getByRole("button", { name: "Results" }).click();
  const results = page.getByRole("dialog");
  await expect(results.getByTestId("cp-recipient")).toHaveCount(1);
  await expect(results.getByTestId("cp-recipient")).toContainText("Asha Rao");
  await expect(results.getByTestId("cp-recipient")).toContainText("Sent");
  await expect(results).toContainText("Skipped: 1 without consent to marketing, 0 with no address for this channel.");
});

test("a text campaign from a template, scheduled for later and back to draft; Telegram must be connected", async ({ page }) => {
  const s = await setup(page);
  await post(page, s.token, "/clients", { firstName: "Dev", lastName: "Shah", phone: "+14165550199", optInSms: true });
  await page.goto(`${WEB}/workflows/campaigns`);
  await page.getByRole("button", { name: "New campaign" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("We miss you");
  await dialog.getByRole("tab", { name: "Text" }).click();
  await expect(dialog.getByLabel("Subject")).toHaveCount(0);
  await expect(dialog.getByTestId("cp-audience")).toContainText("Goes to 1 of 1 clients");
  // A reminder talks about a visit: only templates a campaign can fill are offered.
  await expect(dialog.getByLabel("Start from a template").locator("option")).not.toContainText(["Reminder, a day before"]);
  await dialog.getByLabel("Start from a template").selectOption({ label: "Birthday" });
  await expect(dialog.getByLabel("Message")).toHaveValue(/\{\{first_name\}\}/);
  await dialog.getByLabel("Message").fill("x".repeat(641));
  await expect(dialog.locator(".field-hint.over")).toContainText("641 / 640");
  await dialog.getByRole("button", { name: "Save campaign" }).click();
  await expect(dialog.locator(".field-error")).toContainText("At most 640 characters");
  await dialog.getByLabel("Message").fill("{{first_name}}, it's been a while: 15% off your next visit.");
  await dialog.getByRole("button", { name: "Save campaign" }).click();
  await expect(dialog).toBeHidden();

  const card = page.getByRole("region", { name: "We miss you" });
  await card.getByRole("button", { name: "Send", exact: true }).click();
  const send = page.getByRole("dialog");
  await send.getByRole("radio", { name: "At a time I pick" }).click();
  await send.getByRole("button", { name: "Schedule" }).click();
  await expect(send).toBeHidden();
  await expect(card).toContainText("Scheduled for");
  await page.getByRole("button", { name: "Actions for We miss you" }).click();
  await page.getByRole("menuitem", { name: "Back to draft" }).click();
  await expect(card).toContainText("Draft");

  // Telegram: not connected here, so it can't be chosen to go out.
  await page.getByRole("button", { name: "Actions for We miss you" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByRole("dialog").getByRole("tab", { name: "Telegram" }).click();
  await expect(page.getByRole("dialog")).toContainText("Connect Telegram first (Settings → Channels).");
});
