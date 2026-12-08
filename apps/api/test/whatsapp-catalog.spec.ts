// Phase 11: the salon's WhatsApp catalog and orders from it (PLAN.md §2I "Catalog: sync products/services into the
// WhatsApp catalog; customers order retail products in chat → POS sale"; review log #72). The salon gives the catalog
// it connected in WhatsApp Manager; we check it with Meta, show it on the number, and keep its items in step (only
// changes go; items no longer sold are removed; an item with no picture and no logo is listed, not sent). An order
// from it is taken once, becomes an open POS sale at our prices for the client (found by number or added), and is
// answered with the total and a pay link when the salon takes online payments. CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";
import { WaCatalogService } from "../src/modules/whatsapp/wa-catalog.service";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const uniq = () => `${Date.now().toString(36)}${(++n).toString(36)}`;
const phone = () => `+1416${String(Date.now() % 10_000).padStart(4, "0")}${String(++n % 1000).padStart(3, "0")}`;
const catalogId = () => `77${String(Date.now()).slice(-9)}${++n}`;
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Item = { id: string; title: string; availability: string; price: string; image: Array<{ url: string }>; link: string; brand: string };
type View = { catalogId: string | null; syncedAt: string | null; items: number; problems: Array<{ retailerId: string; name: string; kind: string; message: string | null }>; orders: Array<{ status: string; reason: string | null; saleId: string | null; total: string | null; client: { id: string; name: string } | null; lines: Array<{ retailerId: string; quantity: number; price: number | null; name: string | null; kind: string | null }> }> };

async function waSalon(): Promise<WaSalon> {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
async function product(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/inventory/products", { token: s.token, body: { isRetail: true, ...body } });
  if (r.status !== 201) throw new Error(`product: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const logo = (s: Salon, url: string | null) => q("UPDATE tenants SET logo_url = $2 WHERE id = $1", [s.tenantId, url]);
const items = async (id: string) => ((await call(h, "GET", `/dev/whatsapp/catalog/${id}`)).body as { data: Item[] }).data.sort((a, b) => a.title.localeCompare(b.title));
const view = async (s: Salon) => (await call(h, "GET", "/whatsapp/catalog", { token: s.token })).body as View;
const calls = async (s: WaSalon, method: string) =>
  ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${method === "whatsapp_commerce_settings" || method === "messages" ? s.phoneNumberId : ""}`)).body as { data: Array<{ method: string; account: string; body: Record<string, unknown> }> }).data.filter((c) => c.method === method);
const order = (s: WaSalon, from: string, catalog: string, lines: Array<Record<string, unknown>>, id = `wamid.order.${uniq()}`) => {
  const payload = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: s.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, contacts: [{ profile: { name: "Asha Rao" }, wa_id: from.slice(1) }], messages: [{ from: from.slice(1), id, timestamp: String(Math.floor(Date.now() / 1000)), type: "order", order: { catalog_id: catalog, text: "For Saturday please", product_items: lines } }] } }] }],
  });
  return h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
};
const replies = async (s: WaSalon, to: string) => (await calls(s, "messages")).map((c) => c.body as { to?: string; type?: string; text?: { body: string } }).filter((b) => b.to === to.slice(1) && b.type === "text").map((b) => b.text!.body);
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const v = await f();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  return f();
}

describe("WhatsApp catalog", () => {
  it("is checked with Meta, shown on the number and filled with what the salon sells; only changes go after that", async () => {
    const s = await waSalon();
    const cat = catalogId();
    // Before WhatsApp or a catalog: nothing to sync.
    expect((await view(s)).catalogId).toBeNull();
    expect((await call(h, "POST", "/whatsapp/catalog/sync", { token: s.token })).body.error.code).toBe("CATALOG_NOT_SET");
    // A catalog Meta doesn't know, or not a catalog id at all.
    const unknown = await call(h, "PUT", "/whatsapp/catalog", { token: s.token, body: { catalogId: "4041234567" } });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.code).toBe("CATALOG_NOT_FOUND");
    expect((await call(h, "PUT", "/whatsapp/catalog", { token: s.token, body: { catalogId: "shop" } })).status).toBe(400);

    await logo(s, null);
    const shampoo = await product(s, { name: "Argan shampoo", brand: "Moroccanoil", sellPrice: "24.5", openingStock: 3 });
    const comb = await product(s, { name: "Wide comb", sellPrice: "6" });
    await product(s, { name: "Developer 20 vol", sellPrice: "12", isRetail: false, isProfessional: true });
    await product(s, { name: "Free sample", sellPrice: "0" });
    await q("UPDATE products SET photo_url = 'https://cdn.example.com/argan.jpg' WHERE id = $1", [shampoo]);

    const r = await call(h, "PUT", "/whatsapp/catalog", { token: s.token, body: { catalogId: cat } });
    expect(r.status).toBe(200);
    // No logo: only the shampoo (its own photo) can go; the comb and the services wait for a picture.
    expect(r.body).toMatchObject({ catalogId: cat, items: 1 });
    expect((r.body as View).problems.map((p) => `${p.kind}:${p.name}`).sort()).toEqual(["photo:Colour", "photo:Cut", "photo:Group class", "photo:Wide comb"]);
    // (The stand-in lists its calls newest first.)
    const settings = async () => (await calls(s, "whatsapp_commerce_settings")).map((c) => Object.entries(c.body).map(([k, v]) => `${k}=${String(v)}`).join("&"));
    expect((await settings()).sort()).toEqual(["is_cart_enabled=true", "is_catalog_visible=true"]);
    expect(await items(cat)).toEqual([
      expect.objectContaining({ id: `p_${shampoo}`, title: "Argan shampoo", brand: "Moroccanoil", availability: "in stock", price: "24.50 CAD", image: [{ url: "https://cdn.example.com/argan.jpg" }], condition: "new", description: "Argan shampoo by Moroccanoil" }),
    ]);

    // The salon adds its logo: everything else goes, with the logo as its picture; services link to the booking page.
    await logo(s, "https://cdn.example.com/logo.png");
    expect((await call(h, "POST", "/whatsapp/catalog/sync", { token: s.token })).body).toMatchObject({ items: 5, problems: [] });
    const all = await items(cat);
    expect(all.map((i) => [i.title, i.availability, i.price])).toEqual([
      ["Argan shampoo", "in stock", "24.50 CAD"],
      ["Colour", "available for order", expect.stringMatching(/^\d+\.\d{2} CAD$/)],
      ["Cut", "available for order", expect.stringMatching(/^\d+\.\d{2} CAD$/)],
      ["Group class", "available for order", expect.stringMatching(/^\d+\.\d{2} CAD$/)],
      ["Wide comb", "out of stock", "6.00 CAD"],
    ]);
    expect(all.find((i) => i.title === "Cut")!.image).toEqual([{ url: "https://cdn.example.com/logo.png" }]);
    expect(all.find((i) => i.title === "Cut")!.link).toMatch(/^http.+\/[a-z0-9-]+$/);
    const batches = () => calls(s, "items_batch").then((c) => c.filter((x) => x.account === cat).map((x) => (x.body.requests as Array<{ method: string; id: string }>).map((r) => `${r.method} ${r.id}`).sort()));
    expect((await batches())[0]).toHaveLength(4);

    // Nothing changed: nothing is sent. Then the comb goes off sale and the shampoo's price changes: only those go.
    const before = (await batches()).length;
    await call(h, "POST", "/whatsapp/catalog/sync", { token: s.token });
    expect((await batches()).length).toBe(before);
    expect((await call(h, "PATCH", `/inventory/products/${comb}`, { token: s.token, body: { isRetail: false, isProfessional: true } })).status).toBe(200);
    expect((await call(h, "PATCH", `/inventory/products/${shampoo}`, { token: s.token, body: { sellPrice: "26" } })).status).toBe(200);
    await h.app.get(WaCatalogService).syncAll();
    expect((await batches())[0]).toEqual([`DELETE p_${comb}`, `UPDATE p_${shampoo}`]);
    expect((await items(cat)).map((i) => i.title)).toEqual(["Argan shampoo", "Colour", "Cut", "Group class"]);

    // Removing it takes our items out and hides the catalog.
    const off = await call(h, "DELETE", "/whatsapp/catalog", { token: s.token });
    expect(off.body).toMatchObject({ catalogId: null, items: 0 });
    expect(await items(cat)).toEqual([]);
    expect((await settings()).slice(0, 2).sort()).toEqual(["is_cart_enabled=false", "is_catalog_visible=false"]);
    // Only whoever manages settings.
    const other = await waSalon();
    expect((await view(other)).catalogId).toBeNull();
  });

  it("lists what Meta refused, and sends it again once fixed", async () => {
    const s = await waSalon();
    const cat = catalogId();
    await logo(s, "https://cdn.example.com/logo.png");
    const serum = await product(s, { name: "Serum", sellPrice: "18", openingStock: 1 });
    // Meta can't use this picture.
    await q("UPDATE products SET photo_url = 'https://cdn.example.com/serum' WHERE id = $1", [serum]);
    const v = (await call(h, "PUT", "/whatsapp/catalog", { token: s.token, body: { catalogId: cat } })).body as View;
    expect(v.problems).toEqual([{ retailerId: `p_${serum}`, name: "Serum", kind: "meta", message: "The image couldn't be downloaded" }]);
    expect((await items(cat)).map((i) => i.title)).not.toContain("Serum");
    // Not counted as sent: the next sync sends it again, and once fixed it goes in.
    await q("UPDATE products SET photo_url = 'https://cdn.example.com/serum.jpg' WHERE id = $1", [serum]);
    expect(await h.app.get(WaCatalogService).sync(s.tenantId)).toBe(true);
    expect((await items(cat)).map((i) => i.title)).toContain("Serum");
    expect((await view(s)).problems).toEqual([]);
  });
});

describe("WhatsApp catalog orders", () => {
  async function shop(payments: boolean) {
    const s = await waSalon();
    if (payments) expect((await call(h, "PUT", "/payments/connection", { token: s.token, body: { provider: "stripe", secretKey: `sk_test_${uniq()}abcdefgh`, webhookSecret: `whsec_${uniq()}abcdefgh` } })).status).toBe(200);
    await logo(s, "https://cdn.example.com/logo.png");
    const cat = catalogId();
    const shampoo = await product(s, { name: "Argan shampoo", sellPrice: "24.5", openingStock: 5 });
    const mask = await product(s, { name: "Hair mask", sellPrice: "30", openingStock: 2 });
    expect((await call(h, "PUT", "/whatsapp/catalog", { token: s.token, body: { catalogId: cat } })).status).toBe(200);
    return { s, cat, shampoo, mask };
  }

  it("becomes an open sale for a new client at our prices, answered with the total and a pay link, once", async () => {
    const { s, cat, shampoo, mask } = await shop(true);
    const from = phone();
    const id = `wamid.order.${uniq()}`;
    const lines = [
      // Meta's item_price is ignored for the money: our price list decides.
      { product_retailer_id: `p_${shampoo}`, quantity: 2, item_price: 1, currency: "CAD" },
      { product_retailer_id: `p_${mask}`, quantity: 1, item_price: 30, currency: "CAD" },
      { product_retailer_id: `s_${s.svc.cut}`, quantity: 1, item_price: 40, currency: "CAD" },
      { product_retailer_id: "someone-elses-sku", quantity: 1, item_price: 5, currency: "CAD" },
    ];
    expect((await order(s, from, cat, lines, id)).statusCode).toBe(200);
    // Meta sends it again: still one order, one sale, one answer.
    expect((await order(s, from, cat, lines, id)).statusCode).toBe(200);

    const v = await until(() => view(s), (x) => x.orders.length > 0 && x.orders[0]!.status !== "received");
    expect(v.orders).toHaveLength(1);
    const o = v.orders[0]!;
    expect(o).toMatchObject({ status: "sale", client: { name: "Asha Rao" } });
    expect(o.lines.map((l) => [l.kind, l.name, l.quantity, l.price])).toEqual([
      ["product", "Argan shampoo", 2, 1],
      ["product", "Hair mask", 1, 30],
      ["service", "Cut", 1, 40],
      [null, null, 1, 5],
    ]);
    const sale = (await call(h, "GET", `/sales/${o.saleId}`, { token: s.token })).body as { status: string; total: string; subtotal: string; note: string; client: { id: string; phone: string }; items: Array<{ name: string; qty: number; unitPrice: string }> };
    expect(sale).toMatchObject({ status: "open", subtotal: "79.00", note: "WhatsApp order: For Saturday please", client: { phone: from } });
    expect(sale.items.map((i) => [i.name, i.qty, i.unitPrice])).toEqual([
      ["Argan shampoo", 2, "24.50"],
      ["Hair mask", 1, "30.00"],
    ]);
    expect(o.total).toBe(sale.total);
    expect((await q("SELECT source FROM clients WHERE id = $1", [sale.client.id]))[0].source).toBe("whatsapp order");

    const r = await until(() => replies(s, from), (x) => x.length > 0);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatch(/^Thanks, Asha! .+ has your order:\n2 × Argan shampoo — CA\$49\.00\n1 × Hair mask — CA\$30\.00\nTotal: CA\$\d+\.\d{2}\.\n\nPay here: https?:\/\/\S+\n\nNot available to order here: someone-elses-sku\.\n\nServices are booked rather than ordered, Asha\. Choose a time here: http\S+$/);
    expect((await call(h, "GET", `/sales/${o.saleId}/pay-links`, { token: s.token })).body.data).toHaveLength(1);
    // The team sees it in the client's chat.
    const msgs = await q("SELECT m.body FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.tenant_id = $1 AND m.provider_message_id = $2", [s.tenantId, id]);
    expect(msgs).toEqual([{ body: "🛒 2 × Argan shampoo, 1 × Hair mask, 1 × Cut, 1 × someone-elses-sku\nFor Saturday please" }]);
  });

  it("finds the client by number, and with no online payments they pay at the salon", async () => {
    const { s, cat, mask } = await shop(false);
    const from = phone();
    const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", phone: from, locale: "fr" } });
    expect(c.status).toBe(201);
    await order(s, from, cat, [{ product_retailer_id: `p_${mask}`, quantity: 1, item_price: 30, currency: "CAD" }]);
    const v = await until(() => view(s), (x) => x.orders[0]?.status === "sale");
    expect(v.orders[0]!.client).toEqual({ id: c.body.id, name: "Maya Patel" });
    const [reply] = await until(() => replies(s, from), (x) => x.length > 0);
    expect(reply).toMatch(/^Merci, Maya ! .+ a bien reçu votre commande :\n1 × Hair mask — 30,00\s\$CA\nTotal : .+\.\n\nVous paierez en la récupérant au salon\.$/);
  });

  it("answers without a sale when nothing can be sold, only services were ordered, or the catalog isn't the salon's", async () => {
    const { s, cat, mask } = await shop(false);
    // Only a service: the booking link.
    const a = phone();
    await order(s, a, cat, [{ product_retailer_id: `s_${s.svc.colour}`, quantity: 1, item_price: 80, currency: "CAD" }]);
    expect((await until(() => replies(s, a), (x) => x.length > 0))[0]).toMatch(/^Services are booked rather than ordered, Asha\. Choose a time here: http/);
    // A product no longer sold.
    expect((await call(h, "PATCH", `/inventory/products/${mask}`, { token: s.token, body: { isRetail: false, isProfessional: true } })).status).toBe(200);
    const b = phone();
    await order(s, b, cat, [{ product_retailer_id: `p_${mask}`, quantity: 1, item_price: 30, currency: "CAD" }]);
    expect((await until(() => replies(s, b), (x) => x.length > 0))[0]).toMatch(/^Sorry, Asha, we couldn't take this order\./);
    // Another catalog's order.
    const c = phone();
    await order(s, c, "99999999999", [{ product_retailer_id: `p_${mask}`, quantity: 1, item_price: 30, currency: "CAD" }]);
    await until(() => replies(s, c), (x) => x.length > 0);
    const v = await until(() => view(s), (x) => x.orders.length === 3 && x.orders.every((o) => o.status !== "received"));
    expect(v.orders.map((o) => [o.status, o.saleId, o.reason])).toEqual([
      ["failed", null, "The order came from a catalog that isn't this salon's"],
      ["failed", null, "Nothing in the order is sold any more"],
      ["failed", null, "Only services: answered with the booking link"],
    ]);
    expect((await q("SELECT count(*)::int AS n FROM sales WHERE tenant_id = $1", [s.tenantId]))[0].n).toBe(0);
  });
});
