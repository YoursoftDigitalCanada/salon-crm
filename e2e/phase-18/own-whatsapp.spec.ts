// Phase 18C Settings → Channels → WhatsApp: the owner connects WhatsApp with the salon's own Meta app (App ID, App
// secret, a System User token, the account and number ids) instead of Meta's sign-up window, then pastes the salon's own
// callback URL and verify token into that app. CHANNELS_MODE=fake plays Meta: POST /dev/whatsapp/own-app makes the app,
// token and number (test values made up by the stand-in), and the Graph API answers for them as Meta would.
import { expect, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

type OwnApp = { appId: string; appSecret: string; accessToken: string; wabaId: string; phoneNumberId: string; displayNumber: string };

test("connect WhatsApp with the salon's own Meta app, see its webhook settings, disconnect", async ({ page, request }) => {
  const owner = await registerOwner(page, { timezone: "America/Toronto" });
  const app = (await (await request.post(`${API}/dev/whatsapp/own-app`, { data: { displayNumber: "+1 416-555-0199" } })).json()) as OwnApp;
  await page.goto(`${WEB}/settings/channels`);
  await expect(page.getByTestId("channel-whatsapp")).toHaveCount(0);

  await page.getByTestId("wa-connect-own").click();
  const form = page.getByTestId("wa-own-form");
  await expect(form).toContainText("Connect with your own Meta app");
  await form.getByLabel("App ID", { exact: true }).fill(app.appId);
  await form.getByLabel("App secret", { exact: true }).fill("0".repeat(32));
  await form.getByLabel("Permanent access token", { exact: true }).fill(app.accessToken);
  await form.getByLabel("WhatsApp Business Account ID", { exact: true }).fill(app.wabaId);
  await form.getByLabel("Phone number ID", { exact: true }).fill(app.phoneNumberId);

  // A wrong secret: Meta refuses the app's token; the reason shows under the field and nothing is connected.
  await form.getByRole("button", { name: "Check and connect" }).click();
  await expect(form).toContainText("Meta didn't accept this App ID and App secret together");
  await expect(page.getByTestId("channel-whatsapp")).toHaveCount(0);

  await form.getByLabel("App secret", { exact: true }).fill(app.appSecret);
  await form.getByRole("button", { name: "Check and connect" }).click();
  const row = page.getByTestId("channel-whatsapp");
  await expect(row).toContainText("+1 416-555-0199");
  await expect(row).toContainText("Own Meta app");

  // What to paste in the app's webhook settings: the salon's own URL and verify token, and the fields.
  const hook = page.getByTestId("wa-own-webhook");
  await expect(page.getByTestId("wa-own-callback")).toHaveText(`http://localhost:4000/api/v1/hooks/whatsapp/salon/${owner.tenantId}`);
  const verifyToken = (await page.getByTestId("wa-own-verify-token").textContent())!;
  expect(verifyToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
  await expect(hook).toContainText("messages, message_template_status_update, phone_number_quality_update, account_update, user_preferences");
  await expect(hook.getByRole("button", { name: /Copy/ })).toHaveCount(2);
  // The secret and token are never shown back.
  await expect(page.locator("body")).not.toContainText(app.appSecret);
  await expect(page.locator("body")).not.toContainText(app.accessToken);

  // Meta's handshake on that URL with that token works; with another token it doesn't.
  const ok = await request.get(`${API}/hooks/whatsapp/salon/${owner.tenantId}?hub.mode=subscribe&hub.challenge=4242&hub.verify_token=${verifyToken}`);
  expect(await ok.text()).toBe("4242");
  expect((await request.get(`${API}/hooks/whatsapp/salon/${owner.tenantId}?hub.mode=subscribe&hub.challenge=1&hub.verify_token=wrong`)).status()).toBe(401);

  // Disconnect, asked first: the salon's webhook stops answering.
  await row.getByRole("button", { name: "Disconnect" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByTestId("channel-whatsapp")).toHaveCount(0);
  expect((await request.get(`${API}/hooks/whatsapp/salon/${owner.tenantId}?hub.mode=subscribe&hub.challenge=1&hub.verify_token=${verifyToken}`)).status()).toBe(401);
  await expect(page.getByTestId("wa-connect-own")).toBeVisible();
});
