// Phase 11 WhatsApp costs (PLAN.md §2I "cost tracking"; review log #71): the WhatsApp card shows the last 30 days'
// messages Meta charged and those it didn't (from each message's pricing on Meta's status webhook), and what Meta
// reports charging, by category, in the account's currency (its pricing_analytics, read every hour). CHANNELS_MODE=fake
// plays Meta.
import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { setup } from "../phase-6/fixtures";
import { API, WEB } from "../support/session";

test.use({ locale: "en-IN" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const APP_SECRET = "fake-meta-app-secret-for-tests";

test("the WhatsApp card shows what was charged and what Meta billed for it", async ({ page, request }) => {
  const s = await setup(page);
  await page.goto(`${WEB}/settings/channels`);
  await page.getByRole("button", { name: "Connect WhatsApp" }).click();
  await expect(page.getByTestId("channel-whatsapp")).toContainText("Connected");
  const costs = page.getByTestId("wa-costs");
  await expect(costs).toContainText("Last 30 days: 0 messages charged, 0 free");
  await expect(costs).toContainText("Meta's charges show here within an hour");
  const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { account: { wabaId: string; phoneNumberId: string } };
  const { wabaId, phoneNumberId } = acct.account;

  // Meta's statuses carry each message's pricing: two charged marketing messages, one free service reply.
  const ts = String(Math.floor(Date.now() / 1000));
  const priced = (id: string, type: string, category: string) => ({ id: `wamid.e2e.cost.${id}.${Math.random()}`, status: "delivered", timestamp: ts, pricing: { billable: type === "regular", pricing_model: "PMP", type, category } });
  const payload = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: phoneNumberId }, statuses: [priced("a", "regular", "marketing"), priced("b", "regular", "marketing"), priced("c", "free_customer_service", "service")] } }] }],
  });
  const r = await request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, data: payload });
  expect(r.status()).toBe(200);

  // The hourly read of Meta's charges: the card updates without a reload.
  const today = new Date().toISOString().slice(0, 10);
  const sync = await request.post(`${API}/dev/whatsapp/pricing`, { data: { wabaId, currency: "INR", points: [{ day: today, category: "MARKETING", type: "REGULAR", volume: 2, cost: 1.72 }] } });
  expect(sync.status()).toBe(200);
  await expect(costs).toContainText("Last 30 days: 2 messages charged, 1 free");
  await expect(costs).toContainText("Meta charged ₹1.72 · Marketing ₹1.72");
});
