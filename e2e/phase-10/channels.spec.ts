// Phase 10 Settings → Channels (PLAN.md §2I "Per-tenant credentials", review log #40): the owner connects a Telegram bot
// (a wrong-looking token is caught on its field, one the provider refuses is explained), connects Twilio and sends a
// test text, then disconnects the bot. CHANNELS_MODE=fake stands in for the providers and keeps what was sent.
import { expect, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("connect a Telegram bot and Twilio, send a test text, disconnect", async ({ page }) => {
  await registerOwner(page, { timezone: "America/Toronto" });
  const id = String(Math.floor(10_000_000 + Math.random() * 89_999_999));
  await page.goto(`${WEB}/settings/channels`);
  await expect(page.getByText("Test mode: nothing is sent to Telegram, Viber or Twilio")).toBeVisible();

  const tg = page.getByRole("form", { name: "Connect Telegram" });
  await tg.getByLabel("Bot token").fill("not a token");
  await tg.getByRole("button", { name: "Connect Telegram" }).click();
  await expect(tg.getByText("Paste the token @BotFather gave you: digits, a colon, then letters and digits")).toBeVisible();
  await tg.getByLabel("Bot token").fill(`${id}:rejectedAAAAAAAAAAAAAAAAAAAAAAAA`);
  await tg.getByRole("button", { name: "Connect Telegram" }).click();
  await expect(tg.getByRole("alert")).toHaveText("Telegram didn't accept this token. Check it and try again.");
  await tg.getByLabel("Bot token").fill(`${id}:AAH4kq2Zx_9fJ-3vYpQrL8sTn0wEbCdUi`);
  await tg.getByRole("button", { name: "Connect Telegram" }).click();
  await expect(page.getByTestId("channel-telegram")).toContainText(`@salon_${id}_bot`);
  await expect(page.getByTestId("channel-telegram")).toContainText("Connected");
  await expect(page.getByRole("form", { name: "Replace Telegram" }).getByLabel("Bot token")).toHaveValue("");

  // Twilio, then a test text from the salon's number.
  const sid = `AC${[...Array(32)].map(() => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("")}`;
  const sms = page.getByRole("form", { name: "Connect Text messages (Twilio)" });
  await sms.getByLabel("Account SID").fill(sid);
  await sms.getByLabel("Auth Token").fill("0123456789abcdef0123456789abcdef");
  await sms.getByLabel(/^From/).fill("+16475550123");
  await sms.getByRole("button", { name: "Connect Text messages (Twilio)" }).click();
  await expect(page.getByTestId("channel-sms")).toContainText("+16475550123");
  // Where Twilio sends incoming texts, to set on the number by hand.
  await expect(page.getByTestId("sms-inbound-url")).toHaveText(/\/api\/v1\/hooks\/sms\/[0-9a-f-]{36}$/);
  const test1 = page.getByRole("form", { name: "Send a test text" });
  await test1.getByLabel("Send it to").fill("4165550100");
  await test1.getByRole("button", { name: "Send a test text" }).click();
  await expect(test1.getByText("Use international format, e.g. +14165550100")).toBeVisible();
  await test1.getByLabel("Send it to").fill("+14165550100");
  await test1.getByRole("button", { name: "Send a test text" }).click();
  await expect(test1.getByText("Sent to +14165550100.")).toBeVisible();
  const sent = (await (await page.request.get(`${API}/dev/channels?provider=twilio&account=${sid}`)).json()).data;
  expect(sent[0].body).toMatchObject({ To: "+14165550100", From: "+16475550123" });

  // Disconnect the bot: asked first.
  await page.getByTestId("channel-telegram").getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByRole("dialog")).toContainText("Disconnect Telegram?");
  await page.getByRole("dialog").getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByTestId("channel-telegram")).toHaveCount(0);
  await expect(page.getByRole("form", { name: "Connect Telegram" })).toBeVisible();
});
