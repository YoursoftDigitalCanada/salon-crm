// Phase 11 WhatsApp in the Inbox (PLAN.md review log #59): a client writes to the salon's WhatsApp number; it lands in
// the Inbox live, linked to the client by their number, with until when a free reply can go; the reply goes back by
// WhatsApp and shows Meta's "Read"; a photo shows what it is. A conversation whose 24 hours are over can't be answered
// freely. CHANNELS_MODE=fake plays Meta: messages arrive as Meta's signed webhook.
import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { post } from "../phase-6/fixtures";
import { sql } from "../support/db";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const APP_SECRET = "fake-meta-app-secret-for-tests";

test("a WhatsApp message lands live, is answered within Meta's 24 hours and shows Read; a photo says what it is", async ({ page, request }) => {
  const owner = await registerOwner(page);
  const su = (await (await request.post(`${API}/dev/whatsapp/signup`, { data: {} })).json()) as { code: string; wabaId: string; phoneNumberId: string };
  await post(page, owner.token, "/whatsapp/embedded-signup", su);
  const mobile = `+1416555${String(Date.now() % 10_000).padStart(4, "0")}`;
  await post(page, owner.token, "/clients", { firstName: "Maya", lastName: "Patel", phone: mobile });

  const hook = async (value: Record<string, unknown>) => {
    const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: su.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: su.phoneNumberId }, ...value } }] }] });
    const r = await request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, data: payload });
    expect(r.status()).toBe(200);
  };
  let seq = 0;
  const say = (message: Record<string, unknown>, at = Date.now()) =>
    hook({ contacts: [{ profile: { name: "Maya" }, wa_id: mobile.slice(1) }], messages: [{ from: mobile.slice(1), id: `wamid.e2e.${Date.now()}.${++seq}`, timestamp: String(Math.floor(at / 1000)), ...message }] });

  await say({ type: "text", text: { body: "Hi! Can I move my colour to Friday?" } });
  await page.goto(`${WEB}/inbox`);
  const item = page.getByTestId("ib-item").filter({ hasText: "Maya Patel" });
  await expect(item).toContainText("Can I move my colour to Friday?");
  await expect(item).toContainText("WhatsApp");
  await item.click();
  await expect(page.getByTestId("ib-name")).toHaveText("Maya Patel");
  await expect(page.getByText(`WhatsApp · ${mobile}`)).toBeVisible();
  await expect(page.getByTestId("wa-window")).toContainText("WhatsApp: you can reply until");

  // The reply goes by WhatsApp; Meta says it was read.
  const box = page.getByRole("textbox", { name: "Reply to Maya Patel" });
  await box.fill("Friday at 2pm works. See you then!");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const mine = page.getByTestId("ib-msg").filter({ hasText: "Friday at 2pm works" });
  await expect(mine).toContainText("Sent", { timeout: 15_000 });
  const wamid = (await sql<{ provider_message_id: string }>("SELECT provider_message_id FROM messages WHERE body = $1 AND provider_message_id IS NOT NULL", ["Friday at 2pm works. See you then!"]))[0]!.provider_message_id;
  await hook({ statuses: [{ id: wamid, status: "read", timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: mobile.slice(1) }] });
  await expect(mine).toContainText("Read");

  // A photo arrives while the conversation is open: it says what it is, with its caption.
  await say({ type: "image", image: { caption: "This shade please", mime_type: "image/jpeg", id: "9001" } });
  const photo = page.getByTestId("ib-msg").filter({ hasText: "This shade please" });
  await expect(photo.getByTestId("ib-attach")).toContainText("Photo · not shown here yet");
});

test("after Meta's 24 hours the reply box is closed and says why", async ({ page, request }) => {
  const owner = await registerOwner(page);
  const su = (await (await request.post(`${API}/dev/whatsapp/signup`, { data: {} })).json()) as { code: string; wabaId: string; phoneNumberId: string };
  await post(page, owner.token, "/whatsapp/embedded-signup", su);
  const mobile = `+1416556${String(Date.now() % 10_000).padStart(4, "0")}`;
  const payload = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: su.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: su.phoneNumberId }, contacts: [{ profile: { name: "Ravi" }, wa_id: mobile.slice(1) }], messages: [{ from: mobile.slice(1), id: `wamid.e2e.old.${Date.now()}`, timestamp: String(Math.floor((Date.now() - 30 * 3_600_000) / 1000)), type: "text", text: { body: "Thanks for today!" } }] } }] }],
  });
  const r = await request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, data: payload });
  expect(r.status()).toBe(200);
  await page.goto(`${WEB}/inbox`);
  await page.getByTestId("ib-item").filter({ hasText: "Ravi" }).click();
  await expect(page.getByTestId("wa-window")).toContainText("WhatsApp takes a free reply only within 24 hours");
  await expect(page.getByRole("textbox", { name: "Reply to Ravi" })).toBeDisabled();
});
