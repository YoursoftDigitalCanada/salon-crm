// Phase 11 coexistence with the WhatsApp Business app (PLAN.md §2N "coexistence onboarding"; review log #73): the salon
// connects the number it uses in the app and keeps using the app. The card says so and shows Meta's one-time copy of the
// app's contacts and chats; what the salon sends from the app shows in the Inbox as the salon's; disconnecting in the
// app lets the number go here, with Meta's reason. CHANNELS_MODE=fake plays Meta; webhooks are signed as Meta signs.
import { createHmac } from "node:crypto";
import { expect, type APIRequestContext, test } from "@playwright/test";
import { setup } from "../phase-6/fixtures";
import { API, WEB } from "../support/session";

test.use({ locale: "en-IN" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const APP_SECRET = "fake-meta-app-secret-for-tests";
const hook = async (request: APIRequestContext, wabaId: string, field: string, value: Record<string, unknown>) => {
  const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: wabaId, changes: [{ field, value }] }] });
  const r = await request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, data: payload });
  expect(r.status()).toBe(200);
};

test("a salon connects its WhatsApp Business app number, sees the app's chats in the Inbox, and is told when it disconnects in the app", async ({ page, request }) => {
  const s = await setup(page);
  await page.goto(`${WEB}/settings/channels`);
  await expect(page.getByText("Already answer clients in the WhatsApp Business app?")).toBeVisible();
  await page.getByRole("button", { name: "Connect my WhatsApp Business app number" }).click();
  const row = page.getByTestId("channel-whatsapp");
  await expect(row).toContainText("Connected");
  await expect(row).toContainText("Also in the WhatsApp Business app");
  const sync = page.getByTestId("wa-app-sync");
  await expect(sync.getByTestId("wa-app-contacts")).toHaveText("Contacts asked of Meta · 0 new clients added");
  await expect(sync.getByTestId("wa-app-history")).toHaveText("Chats asked of Meta: they arrive over the next hours");
  await expect(sync).toContainText("Settings → Account → Business Platform → Disconnect");

  const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { account: { wabaId: string; phoneNumberId: string } };
  const { wabaId, phoneNumberId } = acct.account;
  const metadata = { display_phone_number: "15550000000", phone_number_id: phoneNumberId };
  const ts = (d = new Date()) => String(Math.floor(d.getTime() / 1000));

  // The app's contacts and a chat come in: the card counts them without a reload.
  await hook(request, wabaId, "smb_app_state_sync", { messaging_product: "whatsapp", metadata, state_sync: [{ type: "contact", contact: { full_name: "Kavya Rao", first_name: "Kavya", phone_number: "919876500011" }, action: "add", metadata: { timestamp: ts() } }] });
  await hook(request, wabaId, "history", {
    messaging_product: "whatsapp",
    metadata,
    history: [
      {
        metadata: { phase: 0, chunk_order: 1, progress: 100 },
        threads: [
          {
            id: "919876500011",
            context: { wa_id: "919876500011" },
            messages: [
              { from: "919876500011", from_user_id: "IN.k", id: `wamid.e2e.h1.${Math.random()}`, timestamp: ts(new Date(Date.now() - 3 * 86_400_000)), type: "text", text: { body: "Do you do keratin?" }, history_context: { status: "READ" } },
              { from: "15550000000", id: `wamid.e2e.h2.${Math.random()}`, timestamp: ts(new Date(Date.now() - 3 * 86_400_000 + 60_000)), type: "text", text: { body: "Yes, from ₹3,500." }, history_context: { status: "READ" } },
            ],
          },
        ],
      },
    ],
  });
  await expect(sync.getByTestId("wa-app-contacts")).toHaveText("Contacts asked of Meta · 1 new client added");
  await expect(sync.getByTestId("wa-app-history")).toHaveText("Chats 100% copied · 2 messages");

  // The salon answers from the app today; then deletes a message there.
  const gone = `wamid.e2e.echo.${Math.random()}`;
  await hook(request, wabaId, "smb_message_echoes", { messaging_product: "whatsapp", metadata, message_echoes: [{ from: "15550000000", to: "919876500011", id: `wamid.e2e.echo1.${Math.random()}`, timestamp: ts(), type: "text", text: { body: "Saturday 11am is yours." } }] });
  await hook(request, wabaId, "smb_message_echoes", { messaging_product: "whatsapp", metadata, message_echoes: [{ from: "15550000000", to: "919876500011", id: gone, timestamp: ts(), type: "text", text: { body: "Wrong chat, sorry" } }] });
  await hook(request, wabaId, "smb_message_echoes", { messaging_product: "whatsapp", metadata, message_echoes: [{ from: "15550000000", to: "919876500011", id: `wamid.e2e.rv.${Math.random()}`, timestamp: ts(), type: "revoke", revoke: { original_message_id: gone } }] });

  await page.goto(`${WEB}/inbox`);
  const item = page.getByTestId("ib-item").filter({ hasText: "Kavya Rao" });
  await expect(item).toBeVisible();
  await item.click();
  await expect(page.getByTestId("ib-msg").filter({ hasText: "Do you do keratin?" })).toBeVisible();
  await expect(page.getByTestId("ib-msg").filter({ hasText: "Yes, from ₹3,500." })).toBeVisible();
  await expect(page.getByTestId("ib-msg").filter({ hasText: "Saturday 11am is yours." })).toBeVisible();
  await expect(page.getByTestId("ib-msg").filter({ hasText: "Wrong chat, sorry" })).toHaveCount(0);
  await expect(page.getByTestId("ib-attach").filter({ hasText: "Deleted in the WhatsApp Business app" })).toBeVisible();

  // Disconnected in the app: the card says so, with Meta's reason, and offers to connect again.
  await page.goto(`${WEB}/settings/channels`);
  await expect(row).toContainText("Connected");
  await hook(request, wabaId, "account_update", { event: "PARTNER_REMOVED", disconnection_info: { reason: "ACCOUNT_DISCONNECTED", initiated_by: "BUSINESS_USER" } });
  await expect(page.getByText("Your number was disconnected in the WhatsApp Business app (ACCOUNT_DISCONNECTED).")).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Connect my WhatsApp Business app number" })).toBeVisible();
});
