// Phase 11 team bot (PLAN.md §2I "Owner/staff bot"; review log #69): the owner connects their own phone in Settings →
// Notifications by sending the one-time code to the salon's WhatsApp number; the card shows the phone at once (no
// reload), the bot answers "help" and "today" from that phone, and the owner picks what it sends. Disconnecting
// forgets the phone. CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { API, WEB } from "../support/session";
import { phone, salon } from "../phase-7/fixtures";

test.use({ locale: "en-GB", timezoneId: "Asia/Kolkata" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const APP_SECRET = "fake-meta-app-secret-for-tests";

test("the owner connects their WhatsApp with a one-time code and the bot answers them", async ({ page, request }) => {
  const s = await salon(page, "WhatsApp Team Salon");
  await page.goto(`${WEB}/settings/channels`);
  await page.getByRole("button", { name: "Connect WhatsApp" }).click();
  await expect(page.getByTestId("channel-whatsapp")).toContainText("Connected");
  const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { account: { wabaId: string; phoneNumberId: string } };
  const { wabaId, phoneNumberId } = acct.account;

  await page.goto(`${WEB}/settings/notifications`);
  const card = page.getByRole("region", { name: "WhatsApp alerts" }).or(page.locator(".st-card", { hasText: "WhatsApp alerts" })).first();
  await card.getByRole("button", { name: "Connect my WhatsApp" }).click();
  const text = (await card.getByTestId("wa-alerts-code").textContent())!;
  expect(text).toMatch(/^LINK [23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/);
  await expect(card.getByRole("link", { name: "Open WhatsApp" })).toHaveAttribute("href", new RegExp(`^https://wa\\.me/\\d+\\?text=${text.replace(" ", "%20")}$`));

  const mobile = `91${phone()}`;
  const say = async (body: string) => {
    const payload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: phoneNumberId }, contacts: [{ profile: { name: "Owner" }, wa_id: mobile }], messages: [{ from: mobile, id: `wamid.e2e.team.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body } }] } }] }],
    });
    const r = await request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, data: payload });
    expect(r.status()).toBe(200);
  };
  const replies = async () =>
    ((await (await request.get(`${API}/dev/channels?provider=whatsapp&account=${phoneNumberId}`)).json()) as { data: { body: { type?: string; to?: string; text?: { body: string } } }[] }).data
      .map((c) => c.body)
      .filter((b) => b.to === mobile && b.type === "text")
      .map((b) => b.text!.body);

  // Sent from the phone: the card shows it without a reload.
  await say(text);
  await expect.poll(async () => (await replies())[0]).toMatch(/^Connected, .+! This is WhatsApp Team Salon's team bot\./);
  await expect(card.getByTestId("wa-alerts-phone")).toHaveText(`+${mobile}`);
  await expect(card).toContainText("Connected");

  await say("help");
  await expect.poll(async () => (await replies()).find((r) => r.startsWith("Write:"))).toContain("late 10 — tell your next client");
  await say("today");
  await expect.poll(async () => (await replies()).find((r) => r.startsWith("Today ("))).toMatch(/^Today \(.+\): (no appointments\.|\d+ appointments)/);

  // The owner turns off the morning summary; it stays off after a reload.
  await card.getByRole("switch", { name: "Morning summary" }).or(card.getByRole("checkbox", { name: "Morning summary" })).first().click();
  await expect.poll(async () => ((await (await request.get(`${API}/me/whatsapp-alerts`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { dailySummary: boolean }).dailySummary).toBe(false);

  // Disconnect: the bot forgets the phone.
  await card.getByRole("button", { name: "Disconnect" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Disconnect" }).click();
  await expect(card.getByRole("button", { name: "Connect my WhatsApp" })).toBeVisible();
});
