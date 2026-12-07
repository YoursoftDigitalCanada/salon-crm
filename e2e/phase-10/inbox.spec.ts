// Phase 10 Inbox (PLAN.md §2J "unified two-way client conversations … with assign/close/snooze, quick replies",
// §2K "STOP keyword opt-out"; review log #49-50): a Telegram message from a client lands unread and live; it is read,
// answered with a quick reply, linked to the client, given to someone and closed. A conversation started from a client
// by text, a reply that is too long, a snooze until a time, and search. CHANNELS_MODE=fake stands in for the providers.
import { expect, type Page, test } from "@playwright/test";
import { post } from "../phase-6/fixtures";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

/** The salon's Telegram bot (fake); returns a function that posts a client's message as Telegram does. */
async function telegram(page: Page, owner: { token: string; tenantId: string }) {
  const bot = String(Math.floor(10_000_000 + Math.random() * 89_999_999));
  await post(page, owner.token, "/channels/telegram", { channel: "telegram", botToken: `${bot}:AAH4kq2Zx_9fJ-3vYpQrL8sTn0wEbCdUi` }, "put");
  const calls = (await (await page.request.get(`${API}/dev/channels?provider=telegram&account=${bot}`)).json()).data as { method: string; body: Record<string, string> }[];
  const secret = calls.find((c) => c.method === "setWebhook")!.body.secret_token;
  let update = 0;
  return async (chatId: number, text: string, first: string) => {
    update += 1;
    const r = await page.request.post(`${API}/hooks/telegram/${owner.tenantId}`, {
      headers: { "x-telegram-bot-api-secret-token": secret },
      data: { update_id: update, message: { message_id: update, text, chat: { id: chatId, type: "private" }, from: { id: chatId, first_name: first } } },
    });
    expect(r.ok(), await r.text()).toBeTruthy();
  };
}

test("a Telegram message lands unread and live; answered with a quick reply, linked, assigned and closed", async ({ page }) => {
  const owner = await registerOwner(page);
  const say = await telegram(page, owner);
  await post(page, owner.token, "/clients", { firstName: "Asha", lastName: "Rao", phone: "+14165550142" });
  const chat = Math.floor(100_000_000 + Math.random() * 800_000_000);
  await say(chat, "Hi! Do you have time for a balayage on Saturday?", "Asha");

  await page.goto(`${WEB}/inbox`);
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  await expect(page.getByText("1 unread conversation waiting")).toBeVisible();
  const item = page.getByTestId("ib-item").filter({ hasText: "Asha" });
  await expect(item).toContainText("balayage on Saturday");
  await expect(item.getByLabel("1 unread message")).toBeVisible();

  // A quick reply for the whole team.
  await page.getByRole("button", { name: "Quick replies" }).click();
  const qr = page.getByRole("dialog");
  await expect(qr).toContainText("No quick replies yet");
  await qr.getByRole("button", { name: "Add quick reply" }).click();
  await expect(qr.locator(".field-error").first()).toContainText("Give it a name");
  await qr.getByLabel("Name").fill("Saturday");
  await qr.getByLabel("Reply", { exact: true }).fill("Saturday is open from 9 to 6. What time suits you?");
  await qr.getByRole("button", { name: "Add quick reply" }).click();
  await expect(qr.getByRole("list", { name: "Quick replies" })).toContainText("Saturday is open from 9 to 6");
  await qr.getByRole("button", { name: "Close" }).first().click();
  await expect(qr).toBeHidden();

  // Opening it reads it; the reply goes back by Telegram.
  await item.click();
  await expect(page.getByTestId("ib-name")).toHaveText("Asha");
  await expect(page.getByText("All caught up: every message has been read.")).toBeVisible();
  await expect(item.getByLabel("1 unread message")).toHaveCount(0);
  await page.getByRole("group", { name: "Quick replies" }).getByRole("button", { name: "Saturday" }).click();
  const box = page.getByRole("textbox", { name: "Reply to Asha" });
  await expect(box).toHaveValue("Saturday is open from 9 to 6. What time suits you?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(box).toHaveValue("");
  const mine = page.getByTestId("ib-msg").filter({ hasText: "What time suits you?" });
  await expect(mine).toContainText("Owner E2E");
  await expect(mine).toContainText("Sent", { timeout: 15_000 });

  // Her answer arrives while the conversation is open.
  await say(chat, "11 would be perfect", "Asha");
  await expect(page.getByTestId("ib-msg").filter({ hasText: "11 would be perfect" })).toBeVisible();
  await expect(page.getByTestId("ib-msg")).toHaveCount(3);

  // Linked to Asha Rao: the chat becomes hers.
  await page.getByRole("button", { name: "Link to a client" }).first().click();
  const link = page.getByRole("dialog");
  await link.getByPlaceholder("Find a client by name, phone or email").fill("Asha");
  await link.getByRole("button", { name: /Asha Rao/ }).click();
  await expect(link).toBeHidden();
  await expect(page.getByTestId("ib-name")).toHaveText("Asha Rao");
  await expect(page.getByRole("button", { name: "Client profile" })).toBeVisible();

  // Mine, then closed.
  await page.getByRole("button", { name: "Assign to" }).click();
  await page.getByRole("menuitem", { name: "Me" }).click();
  await expect(page.getByText("Assigned to you")).toBeVisible();
  await page.getByRole("group", { name: "Assigned" }).getByRole("button", { name: "Unassigned" }).click();
  await expect(page.getByTestId("ib-item")).toHaveCount(0);
  await expect(page.getByText("No conversations here")).toBeVisible();
  await page.getByRole("group", { name: "Assigned" }).getByRole("button", { name: "Mine" }).click();
  await expect(page.getByTestId("ib-item")).toHaveCount(1);

  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByTestId("ib-item")).toHaveCount(0);
  await page.getByRole("navigation", { name: "Conversations" }).getByRole("button", { name: /Closed/ }).click();
  await expect(page.getByTestId("ib-item").filter({ hasText: "Asha Rao" })).toBeVisible();
  await page.getByTestId("ib-item").filter({ hasText: "Asha Rao" }).click();
  await page.getByRole("button", { name: "Reopen" }).click();
  await expect(page.getByTestId("ib-item")).toHaveCount(0);
});

test("a text conversation started from a client; too long a reply is refused; snoozed until a time; search", async ({ page }) => {
  const owner = await registerOwner(page);
  const sid = `AC${[...Array(32)].map(() => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("")}`;
  await post(page, owner.token, "/channels/sms", { channel: "sms", provider: "twilio", accountSid: sid, authToken: "0123456789abcdef0123456789abcdef", from: "+16475550123" }, "put");
  await post(page, owner.token, "/clients", { firstName: "Dev", lastName: "Shah", phone: "+14165550199" });
  await post(page, owner.token, "/clients", { firstName: "Mira", lastName: "Kaur", email: "mira.kaur@e2e.test" });

  await page.goto(`${WEB}/inbox`);
  await expect(page.getByText("No conversations here")).toBeVisible();
  await page.getByRole("button", { name: "New conversation" }).click();
  const start = page.getByRole("dialog");
  // Telegram: Mira has never written to the bot (and there is no bot).
  await start.getByPlaceholder("Find a client by name, phone or email").fill("Mira");
  await start.getByRole("button", { name: /Mira Kaur/ }).click();
  await start.getByRole("tab", { name: "Text" }).click();
  await start.getByRole("button", { name: "Open conversation" }).click();
  await expect(start.getByRole("alert")).toContainText("This client has no mobile number");
  await start.getByRole("button", { name: "Change" }).click();
  await start.getByPlaceholder("Find a client by name, phone or email").fill("Dev");
  await start.getByRole("button", { name: /Dev Shah/ }).click();
  await start.getByRole("button", { name: "Open conversation" }).click();
  await expect(start).toBeHidden();
  await expect(page.getByTestId("ib-name")).toHaveText("Dev Shah");
  await expect(page.getByText("No messages yet").first()).toBeVisible();

  const box = page.getByRole("textbox", { name: "Reply to Dev Shah" });
  await box.fill("x".repeat(1601));
  await expect(page.locator(".ib-box-tools small.over")).toContainText("1601 / 1600");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.locator(".ib-compose").getByRole("alert")).toContainText("At most 1600 characters");
  await box.fill("Hi Dev, your colour is due. Shall I book you in?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByTestId("ib-msg").filter({ hasText: "Shall I book you in?" })).toContainText("Sent", { timeout: 15_000 });
  const texts = (await (await page.request.get(`${API}/dev/channels?provider=twilio&account=${sid}`)).json()).data as { body: Record<string, string> }[];
  expect(texts.map((t) => t.body)).toContainEqual(expect.objectContaining({ To: "+14165550199", From: "+16475550123", Body: "Hi Dev, your colour is due. Shall I book you in?" }));

  // Snoozed until a time: out of Open, into Snoozed.
  await page.getByRole("button", { name: "Snooze", exact: true }).click();
  await page.getByRole("menuitem", { name: "Pick a time…" }).click();
  const snooze = page.getByRole("dialog");
  const later = new Date(Date.now() + 2 * 86_400_000);
  const p = (n: number) => String(n).padStart(2, "0");
  await snooze.getByLabel("Opens again on").fill(`${later.getFullYear()}-${p(later.getMonth() + 1)}-${p(later.getDate())}T10:00`);
  await snooze.getByRole("button", { name: "Snooze" }).click();
  await expect(snooze).toBeHidden();
  await expect(page.getByText(/Snoozed until/)).toBeVisible();
  await expect(page.getByTestId("ib-item")).toHaveCount(0);
  await page.getByRole("navigation", { name: "Conversations" }).getByRole("button", { name: /Snoozed/ }).click();
  await expect(page.getByTestId("ib-item").filter({ hasText: "Dev Shah" })).toBeVisible();

  // Search by words from a message, then something that isn't there.
  await page.getByRole("navigation", { name: "Conversations" }).getByRole("button", { name: /All/ }).click();
  await page.getByPlaceholder("Search names, numbers, messages…").fill("colour");
  await expect(page.getByTestId("ib-item")).toHaveCount(1);
  await page.getByPlaceholder("Search names, numbers, messages…").fill("pedicure");
  await expect(page.getByText("Nothing matches “pedicure”")).toBeVisible();
});
