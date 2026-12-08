// Phase 11 WhatsApp catalog orders (PLAN.md §2I "Catalog: sync products/services into the WhatsApp catalog; customers
// order retail products in chat → POS sale"; review log #72): the salon gives the catalog it connected in WhatsApp
// Manager; its products and online services go in (an item with no photo waits for one, or for the salon's logo); a
// client's order from the chat becomes an open sale at the till, shows on the card without a reload, and is answered
// with the total. CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { post, setup } from "../phase-6/fixtures";
import { API, WEB } from "../support/session";

test.use({ locale: "en-IN" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const APP_SECRET = "fake-meta-app-secret-for-tests";
// A 1×1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

test("the salon's catalog fills from its products and a WhatsApp order becomes an open sale", async ({ page, request }) => {
  const s = await setup(page);
  const auth = { authorization: `Bearer ${s.token}` };
  await page.goto(`${WEB}/settings/channels`);
  await page.getByRole("button", { name: "Connect WhatsApp" }).click();
  await expect(page.getByTestId("channel-whatsapp")).toContainText("Connected");
  const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: auth })).json()) as { account: { wabaId: string; phoneNumberId: string } };
  const { wabaId, phoneNumberId } = acct.account;
  const shampoo = (await post(page, s.token, "/inventory/products", { name: "Argan shampoo", sellPrice: "450", openingStock: 4, isRetail: true })).id;

  // Not a catalog id; then the real one. No photo and no logo yet: nothing can go in.
  const row = page.getByTestId("wa-catalog");
  await row.getByLabel("Catalog ID").fill("shop");
  await row.getByRole("button", { name: "Use this catalog" }).click();
  await expect(row).toContainText("The catalog ID is the number shown in Commerce Manager");
  const catalogId = `78${Date.now()}`;
  await row.getByLabel("Catalog ID").fill(catalogId);
  await row.getByRole("button", { name: "Use this catalog" }).click();
  await expect(row.getByTestId("wa-catalog-state")).toContainText(`Catalog ${catalogId}: 0 items`);
  await expect(row).toContainText("Not in the catalog until they have a photo");
  await expect(row).toContainText("Argan shampoo");

  // The salon adds its logo: the next sync puts everything in.
  const up = await request.post(`${API}/business/logo`, { headers: auth, multipart: { logo: { name: "logo.png", mimeType: "image/png", buffer: PNG } } });
  expect(up.status()).toBeLessThan(300);
  await row.getByRole("button", { name: "Sync now" }).click();
  await expect(row.getByTestId("wa-catalog-state")).toContainText(`Catalog ${catalogId}: 2 items`);
  await expect(row).not.toContainText("Not in the catalog");
  const items = ((await (await request.get(`${API}/dev/whatsapp/catalog/${catalogId}`)).json()) as { data: Array<{ id: string; title: string; price: string; availability: string }> }).data;
  expect(items.map((i) => [i.title, i.availability]).sort()).toEqual([["Argan shampoo", "in stock"], ["Cut", "available for order"]]);
  expect(items.find((i) => i.title === "Argan shampoo")!.price).toBe("450.00 INR");

  // A client orders two from the chat: the card shows the open sale at once.
  const mobile = `9198${String(Date.now()).slice(-8)}`;
  const payload = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: phoneNumberId }, contacts: [{ profile: { name: "Neha Kapoor" }, wa_id: mobile }], messages: [{ from: mobile, id: `wamid.e2e.order.${Date.now()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "order", order: { catalog_id: catalogId, text: "", product_items: [{ product_retailer_id: `p_${shampoo}`, quantity: 2, item_price: 450, currency: "INR" }] } }] } }] }],
  });
  const r = await request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, data: payload });
  expect(r.status()).toBe(200);
  const orders = row.getByTestId("wa-orders");
  await expect(orders).toContainText("Neha Kapoor");
  await expect(orders).toContainText("2 × Argan shampoo");
  await expect(orders).toContainText(/Open sale · \d+\.\d{2}/);

  // The client is answered with what they ordered and the total.
  await expect
    .poll(async () =>
      ((await (await request.get(`${API}/dev/channels?provider=whatsapp&account=${phoneNumberId}`)).json()) as { data: Array<{ body: { to?: string; type?: string; text?: { body: string } } }> }).data
        .map((c) => c.body)
        .find((b) => b.to === mobile && b.type === "text")?.text?.body,
    )
    .toMatch(/^Thanks, Neha! .+ has your order:\n2 × Argan shampoo — ₹900\.00\nTotal: ₹[\d,]+\.\d{2}\.\n\nPay when you collect it at the salon\.$/);
});
