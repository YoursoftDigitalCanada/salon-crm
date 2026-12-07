// Phase 10 message log (PLAN.md §2I "Notification log with status + retry", review log #41): a test text from Twilio
// keys the provider refuses fails and shows in Automations → Message log with the reason; filters narrow the list;
// once the keys are right it is sent again from there. CHANNELS_MODE=fake stands in for Twilio.
import { expect, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("a failed text shows in the message log with why, and is sent again once Twilio is fixed", async ({ page }) => {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
  const sid = `AC${[...Array(32)].map(() => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("")}`;
  const twilio = (authToken: string) => page.request.put(`${API}/channels/sms`, { headers, data: { channel: "sms", provider: "twilio", accountSid: sid, authToken, from: "+16475550123" } });
  expect((await twilio("0".repeat(32))).ok()).toBe(true);
  const test1 = await page.request.post(`${API}/channels/sms/test`, { headers, data: { to: "+14165550100" } });
  expect(test1.status()).toBe(400);

  // From Automations to its message log.
  await page.goto(`${WEB}/workflows`);
  await page.getByRole("tab", { name: "Message log" }).click();
  await expect(page).toHaveURL(`${WEB}/workflows/log`);
  const row = page.getByTestId("log-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("+14165550100");
  await expect(row).toContainText("Test text");
  await expect(row).toContainText("Failed");
  await expect(row).toContainText("Authenticate (Twilio 20003)");

  // Filters: by status and by what was searched.
  await page.getByLabel("Status").selectOption("sent");
  await expect(page.getByText("No messages match")).toBeVisible();
  await page.getByLabel("Status").selectOption("failed");
  await expect(row).toHaveCount(1);
  await page.getByPlaceholder("Search by recipient or text").fill("+1999");
  await expect(page.getByText("No messages match")).toBeVisible();
  await page.getByPlaceholder("Search by recipient or text").fill("");
  await page.getByLabel("Status").selectOption("");
  await expect(row).toHaveCount(1);

  // Still the wrong keys: it fails again. Right keys: sent.
  await row.getByRole("button", { name: "Send again to +14165550100" }).click();
  await expect(page.getByText("It still couldn't be sent")).toBeVisible();
  await expect(row).toContainText("Failed");
  expect((await twilio("0123456789abcdef0123456789abcdef")).ok()).toBe(true);
  await row.getByRole("button", { name: "Send again to +14165550100" }).click();
  await expect(page.getByText("Sent again")).toBeVisible();
  await expect(row).toContainText("Sent");
  await expect(row.getByRole("button", { name: /Send again/ })).toHaveCount(0);
  const sent = (await (await page.request.get(`${API}/dev/channels?provider=twilio&account=${sid}`)).json()).data;
  expect(sent[0].body).toMatchObject({ To: "+14165550100", From: "+16475550123" });
});
