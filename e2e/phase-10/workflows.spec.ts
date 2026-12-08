// Phase 10 workflows screen (PLAN.md §2I "Workflow builder … on/off, run log", review log #45-46): the three ready-made
// workflows are there and off; one is switched on and a finished visit shows up in its run log; a workflow is built
// in the builder, refused while it can't run, saved, and its run waits as it should.
// WhatsApp and AI call steps: recorded and queued (their channels come in Phases 11 and 13).
import { expect, test } from "@playwright/test";
import { at, post, setup } from "../phase-6/fixtures";
import { uniqueEmail, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("ready-made workflows, switching one on, building one, and the run log after a visit", async ({ page }) => {
  const s = await setup(page);
  await post(page, s.token, "/tags", { name: "Colour client" });
  const client = await post(page, s.token, "/clients", { firstName: "Maya", lastName: "Patel", email: uniqueEmail("maya"), phone: "+14165550188" });

  await page.goto(`${WEB}/workflows`);
  const cards = page.locator(".wf-grid > *");
  await expect(cards).toHaveCount(6);
  await expect(page.getByTestId("wf-active")).toContainText("0");
  await expect(page.getByRole("region", { name: "Thank you after a visit" })).toContainText("A visit is finished");
  await expect(page.getByRole("region", { name: "We miss you (60 days)" })).toContainText("No visit for 60 days");
  await page.getByRole("switch", { name: "Turn on Thank you after a visit" }).click();
  await expect(page.getByRole("switch", { name: "Turn off Thank you after a visit" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("wf-active")).toContainText("1");

  // Build one: refused while a wait is last and the task has no title, then saved.
  await page.getByRole("button", { name: "Create workflow" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Colour check-in");
  await dialog.getByRole("button", { name: "Create a task" }).click();
  await dialog.getByRole("button", { name: "Wait", exact: true }).click();
  await dialog.getByRole("button", { name: "Save workflow" }).click();
  await expect(dialog.getByText("Write the task")).toBeVisible();
  await expect(dialog.getByText("A wait needs a step after it")).toBeVisible();
  // Start again: the wait, the task and the default thank-you out; then wait, tag, task.
  for (const n of [3, 2, 1]) await dialog.getByRole("button", { name: `Remove step ${n}` }).click();
  await dialog.getByRole("button", { name: "Wait", exact: true }).click();
  await dialog.getByRole("button", { name: "Add a tag" }).click();
  await dialog.getByRole("button", { name: "Create a task" }).click();
  await dialog.getByLabel("Task for the team").fill("Call about the colour");
  await dialog.getByRole("button", { name: "Add a condition" }).click();
  await expect(dialog.locator(".wb-preview")).toContainText("Only when the client has the tag Colour client");
  await expect(dialog.getByTestId("wf-step")).toHaveCount(3);
  await dialog.getByRole("button", { name: "Save workflow" }).click();
  await expect(dialog).toBeHidden();
  await expect(cards).toHaveCount(7);
  const mine = page.getByRole("region", { name: "Colour check-in" });
  await expect(mine).toContainText("Wait 24 hours");
  await expect(mine).toContainText("Tag: Colour client");
  await expect(mine).toContainText("Task: Call about the colour");

  // A finished visit: the thank-you run, sent by email and text.
  const appt = await post(page, s.token, "/appointments", { serviceIds: [s.cut], staffId: s.staff.asha, startsAt: at("10:00"), clientId: client.id });
  await post(page, s.token, `/appointments/${appt.id}/complete`, {});
  await page.getByRole("button", { name: "Actions for Thank you after a visit" }).click();
  await page.getByRole("menuitem", { name: "Run log" }).click();
  const run = page.getByRole("dialog").getByTestId("wf-run");
  await expect(run).toHaveCount(1);
  await expect(run).toContainText("Maya Patel");
  await expect(run).toContainText("Done");
  await expect(run).toContainText("Send: Thank you: sent by Email, Text");
});

test("the trigger decides the messages: a birthday workflow can't send a thank-you, a lapse needs days", async ({ page }) => {
  await setup(page);
  await page.goto(`${WEB}/workflows`);
  await page.getByRole("button", { name: "Create workflow" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Lapsed");
  await expect(dialog.getByLabel("Message")).toHaveValue("thank_you");
  await dialog.getByRole("radio", { name: "It's the client's birthday" }).click();
  await expect(dialog.getByLabel("Message")).toHaveValue("birthday");
  await expect(dialog.getByLabel("Message").locator("option")).toHaveText(["Send: We miss you", "Send: Birthday"]);
  await dialog.getByRole("radio", { name: "A client hasn't been in for a while" }).click();
  await dialog.getByLabel("Days since the last visit").fill("3");
  await dialog.getByRole("button", { name: "Save workflow" }).click();
  await expect(dialog.locator(".field-error")).toContainText(/7/);
  await dialog.getByLabel("Days since the last visit").fill("90");
  await dialog.getByLabel("Message").selectOption("reactivation");
  await dialog.getByRole("button", { name: "Save workflow" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("region", { name: "Lapsed" })).toContainText("No visit for 90 days");
  await expect(page.getByRole("region", { name: "Lapsed" })).toContainText("Send: We miss you");
});

test("WhatsApp and AI call steps: the call reason follows the trigger; after a visit WhatsApp needs the opt-in and the call is queued", async ({ page }) => {
  const s = await setup(page);
  const client = await post(page, s.token, "/clients", { firstName: "Asha", lastName: "Rao", phone: "+14165550177" });
  await page.goto(`${WEB}/workflows`);
  await page.getByRole("button", { name: "Create workflow" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Visit follow-up");
  // The default message step out; a WhatsApp thank-you and a feedback call in.
  await dialog.getByRole("button", { name: "Remove step 1" }).click();
  await dialog.getByRole("button", { name: "WhatsApp message" }).click();
  await dialog.getByRole("button", { name: "AI call" }).click();
  await dialog.getByLabel("Why the AI calls").selectOption({ label: "AI call: ask how the visit went" });
  await expect(dialog.locator(".wb-preview")).toContainText("WhatsApp: Thank you");
  await expect(dialog.locator(".wb-preview")).toContainText("AI call: ask how the visit went");
  await dialog.getByRole("button", { name: "Save workflow" }).click();
  await expect(dialog).toBeHidden();
  const card = page.getByRole("region", { name: "Visit follow-up" });
  await expect(card).toContainText("AI call: ask how the visit went");
  await page.getByRole("switch", { name: "Turn on Visit follow-up" }).click();
  await expect(page.getByRole("switch", { name: "Turn off Visit follow-up" })).toHaveAttribute("aria-checked", "true");

  const appt = await post(page, s.token, "/appointments", { serviceIds: [s.cut], staffId: s.staff.asha, startsAt: at("11:00"), clientId: client.id });
  await post(page, s.token, `/appointments/${appt.id}/complete`, {});
  await page.getByRole("button", { name: "Actions for Visit follow-up" }).click();
  await page.getByRole("menuitem", { name: "Run log" }).click();
  const run = page.getByRole("dialog").getByTestId("wf-run");
  await expect(run).toContainText("Asha Rao");
  // Since Phase 11 the step sends (review log #65): this client hasn't opted in to WhatsApp.
  await expect(run).toContainText("WhatsApp: Thank you: not sent, the client hasn't opted in to WhatsApp");
  await expect(run).toContainText("AI call: ask how the visit went: queued for the AI assistant");
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).first().click();

  // A birthday workflow can't ask for visit feedback (nor, since Phase 13's CALL_REASON_TRIGGERS, invite back or rebook:
  // those follow their own triggers); it calls for the birthday or a general reason.
  await page.getByRole("button", { name: "Create workflow" }).click();
  await dialog.getByRole("radio", { name: "It's the client's birthday" }).click();
  await dialog.getByRole("button", { name: "AI call" }).click();
  await expect(dialog.getByLabel("Why the AI calls").locator("option")).toHaveText([
    "AI call: follow up on their enquiry",
    "AI call: wish them a happy birthday",
    "AI call: share the salon's news or offer",
    "AI call: check in with them",
  ]);
  await expect(dialog.getByLabel("Why the AI calls").locator("option", { hasText: "ask how the visit went" })).toHaveCount(0);
});
