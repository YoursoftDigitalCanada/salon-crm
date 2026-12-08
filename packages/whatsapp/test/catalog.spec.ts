import type { Fetch } from "@salon/channels";
import { ChannelError } from "@salon/channels";
import { waCatalogBatch, waCatalogInfo, waCatalogItem, waCatalogPrice, waCommerceSettings, waParseOrder, waParseWebhook } from "../src";

function fake(answers: Array<[number, unknown]>) {
  const calls: Array<{ url: string; init: Parameters<Fetch>[1] }> = [];
  const f: Fetch = async (url, init) => {
    calls.push({ url, init });
    const [status, body] = answers[Math.min(calls.length - 1, answers.length - 1)] ?? [500, {}];
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  return { f, calls };
}

describe("WhatsApp catalog (review log #72)", () => {
  it("writes items as Meta's PRODUCT_ITEM wants them", () => {
    expect(waCatalogPrice("250", "inr")).toBe("250.00 INR");
    expect(waCatalogPrice(9.9, "USD")).toBe("9.90 USD");
    const long = "x".repeat(150);
    const i = waCatalogItem({ id: "p_1", title: ` ${long} `, description: "", availability: "in stock", brand: "Glow", link: "https://book.test/glow", image: "https://img.test/a.jpg", price: "250.00 INR" });
    expect(i.title).toHaveLength(100);
    expect(i.title.endsWith("…")).toBe(true);
    expect(i.description).toBe(long);
    expect(i).toMatchObject({ id: "p_1", condition: "new", image: [{ url: "https://img.test/a.jpg" }], price: "250.00 INR" });
  });

  it("reads the catalog, shows it on the number and sends changes in one batch", async () => {
    const { f, calls } = fake([
      [200, { id: "111222333", name: "Glow shop" }],
      [200, { success: true }],
      [200, { success: true }],
      [200, { handles: ["h1"], validation_status: [{ retailer_id: "p_2", errors: [{ message: "Image too small" }], warnings: [] }] }],
    ]);
    expect(await waCatalogInfo(f, "tok", "111222333", "https://g.test")).toEqual({ id: "111222333", name: "Glow shop" });
    await waCommerceSettings(f, "tok", "555", true, "https://g.test");
    const item = waCatalogItem({ id: "p_1", title: "Shampoo", description: "", availability: "in stock", brand: "Glow", link: "https://b.test", image: "https://i.test/1.jpg", price: "10.00 USD" });
    const r = await waCatalogBatch(f, "tok", "111222333", [{ method: "UPDATE", data: item }, { method: "DELETE", data: { id: "p_9" } }], "https://g.test");
    expect(r).toEqual({ handles: ["h1"], errors: [{ retailerId: "p_2", message: "Image too small" }] });
    expect(calls.map((c) => `${c.init?.method} ${c.url}`)).toEqual([
      "GET https://g.test/v25.0/111222333?fields=id,name",
      "POST https://g.test/v25.0/555/whatsapp_commerce_settings?is_catalog_visible=true",
      "POST https://g.test/v25.0/555/whatsapp_commerce_settings?is_cart_enabled=true",
      "POST https://g.test/v25.0/111222333/items_batch",
    ]);
    expect(JSON.parse(String(calls[3]!.init?.body))).toEqual({ item_type: "PRODUCT_ITEM", allow_upsert: true, requests: [{ method: "UPDATE", data: item }, { method: "DELETE", data: { id: "p_9" } }] });
    expect(calls[3]!.init?.headers?.authorization).toBe("Bearer tok");
  });

  it("fails when Meta refuses the catalog", async () => {
    const { f } = fake([[400, { error: { message: "Unsupported get request. Object with ID '1' does not exist", code: 100 } }]]);
    await expect(waCatalogInfo(f, "tok", "12345", "https://g.test")).rejects.toBeInstanceOf(ChannelError);
    const { f: f2 } = fake([[200, { success: false }]]);
    await expect(waCommerceSettings(f2, "tok", "555", false, "https://g.test")).rejects.toThrow();
  });

  it("reads an order from the webhook, skipping lines that aren't items", () => {
    expect(waParseOrder(null)).toBeNull();
    expect(waParseOrder({ text: "x" })).toBeNull();
    const out = waParseWebhook({
      object: "whatsapp_business_account",
      entry: [{ id: "1", changes: [{ field: "messages", value: { metadata: { phone_number_id: "555" }, contacts: [{ profile: { name: "Asha" }, wa_id: "919876543210" }], messages: [{
        from: "919876543210", id: "wamid.o1", timestamp: "1750263773", type: "order",
        order: { catalog_id: "194836987003835", text: "Love these!", product_items: [
          { product_retailer_id: "di9ozbzfi4", quantity: 2, item_price: 30, currency: "USD" },
          { product_retailer_id: "nqryix03ez", quantity: "1", item_price: "25", currency: "USD" },
          { product_retailer_id: "bad", quantity: 0, item_price: 1, currency: "USD" },
          { quantity: 1 },
        ] },
      }] } }] }],
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "message", type: "order", from: "+919876543210", text: "Love these!", order: { catalogId: "194836987003835", text: "Love these!", items: [
      { retailerId: "di9ozbzfi4", quantity: 2, price: 30, currency: "USD" },
      { retailerId: "nqryix03ez", quantity: 1, price: 25, currency: "USD" },
    ] } });
  });
});
