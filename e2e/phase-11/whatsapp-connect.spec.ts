// Phase 11 Settings → Channels → WhatsApp (PLAN.md review log #54): the owner connects the salon's own WhatsApp number
// through Meta's Embedded Signup. CHANNELS_MODE=fake plays Meta: the button stands in for Meta's popup, and the Graph
// API calls (code exchange, webhooks subscription, number registration) are answered as Meta's reference shows.
import { expect, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("connect WhatsApp through the sign-up, connect another number, disconnect", async ({ page, request }) => {
  await registerOwner(page, { timezone: "America/Toronto" });
  await page.goto(`${WEB}/settings/channels`);
  await expect(page.getByText("Test mode: nothing is sent to WhatsApp, Telegram, Viber, Twilio or MSG91")).toBeVisible();
  await expect(page.getByTestId("channel-whatsapp")).toHaveCount(0);

  await page.getByRole("button", { name: "Connect WhatsApp" }).click();
  const row = page.getByTestId("channel-whatsapp");
  await expect(row).toContainText(/^\+1 555-\d{3}-\d{4}/);
  await expect(row).toContainText("Connected");
  const first = (await row.locator("strong").textContent())!;

  // Meta was asked to subscribe our app and register the number (the stand-in kept the calls).
  const calls = (await (await request.get(`${API}/dev/channels?provider=whatsapp`)).json()) as { data: { method: string }[] };
  expect(calls.data.map((c) => c.method)).toEqual(expect.arrayContaining(["oauth/access_token", "subscribed_apps", "register"]));

  // Another number replaces the first.
  await page.getByRole("button", { name: "Connect another number" }).click();
  await expect(row.locator("strong")).not.toHaveText(first);
  await expect(page.getByTestId("channel-whatsapp")).toHaveCount(1);

  // Disconnect, asked first.
  await row.getByRole("button", { name: "Disconnect" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Messages stop going out by WhatsApp from this salon");
  await dialog.getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByTestId("channel-whatsapp")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Connect WhatsApp" })).toBeVisible();
});
