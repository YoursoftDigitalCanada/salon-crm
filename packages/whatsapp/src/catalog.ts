// The salon's WhatsApp catalog (PLAN.md review log #72), from Meta's docs read 2026-12-08:
// - one catalog per WhatsApp account hierarchy, connected to it in WhatsApp Manager (no API for that was found), and
//   the same catalog serves every number (…/whatsapp/catalogs/upload-inventory);
// - POST /<PHONE_NUMBER_ID>/whatsapp_commerce_settings?is_catalog_visible=true (default false) shows it on the number's
//   profile and in chats; ?is_cart_enabled= (default true) the cart; both answer { success: true }
//   (…/whatsapp/catalogs/set-commerce-settings);
// - POST /<CATALOG_ID>/items_batch { item_type: "PRODUCT_ITEM", allow_upsert, requests: [{ method: CREATE | UPDATE |
//   DELETE, data }] } (at most 5000, under 3000 advised) → { handles, validation_status: [{ retailer_id, errors,
//   warnings }] }; PRODUCT_ITEM data needs id (≤ 100), title (≤ 100), description (≤ 5000), availability ("in stock",
//   "out of stock", "available for order", "discontinued"), condition ("new"…), brand, link, image [{ url }] and price
//   as "9.99 USD" (…/marketing-api/reference/product-catalog/items_batch);
// - GET /<CATALOG_ID>?fields=id,name: the catalog node (…/marketing-api/reference/product-catalog);
// - an order the client sends from it arrives on the messages webhook as type "order": order { catalog_id, text,
//   product_items: [{ product_retailer_id, quantity, item_price, currency }] } (…/webhooks/reference/messages/order).
import type { Fetch } from "@salon/channels";
import { GRAPH_BASE, graph, graphError } from "./cloud";

export const WA_CATALOG_BATCH_MAX = 3000;

export type WaAvailability = "in stock" | "out of stock" | "available for order" | "discontinued";

/** One item as Meta's PRODUCT_ITEM wants it. */
export interface WaCatalogItem {
  id: string;
  title: string;
  description: string;
  availability: WaAvailability;
  condition: "new";
  brand: string;
  link: string;
  image: Array<{ url: string }>;
  /** "9.99 USD" */
  price: string;
}

export type WaCatalogRequest = { method: "UPDATE"; data: WaCatalogItem } | { method: "DELETE"; data: { id: string } };

/** Our price (a decimal string or number, major units) and currency as Meta writes it: "250.00 INR". */
export const waCatalogPrice = (amount: string | number, currency: string) => `${Number(amount).toFixed(2)} ${currency.toUpperCase()}`;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** An item, its texts cut to Meta's lengths. */
export function waCatalogItem(i: Omit<WaCatalogItem, "condition" | "image"> & { image: string }): WaCatalogItem {
  return {
    id: cut(i.id, 100),
    title: cut(i.title.trim(), 100),
    description: cut(i.description.trim() || i.title.trim(), 5000),
    availability: i.availability,
    condition: "new",
    brand: cut(i.brand.trim(), 100),
    link: i.link,
    image: [{ url: i.image }],
    price: i.price,
  };
}

/** The catalog exists and our token may use it: its name. */
export async function waCatalogInfo(fetchImpl: Fetch, token: string, catalogId: string, base = GRAPH_BASE): Promise<{ id: string; name: string | null }> {
  const j = await graph(fetchImpl, token, "GET", `${encodeURIComponent(catalogId)}?fields=id,name`, undefined, base);
  if (typeof j.id !== "string") throw graphError(404, { error: { message: "Catalog not found" } });
  return { id: j.id, name: typeof j.name === "string" ? j.name : null };
}

/** Shows the catalog (and the cart) on the number, or hides it. */
export async function waCommerceSettings(fetchImpl: Fetch, token: string, phoneNumberId: string, visible: boolean, base = GRAPH_BASE) {
  for (const q of [`is_catalog_visible=${visible}`, `is_cart_enabled=${visible}`]) {
    const j = await graph(fetchImpl, token, "POST", `${encodeURIComponent(phoneNumberId)}/whatsapp_commerce_settings?${q}`, undefined, base);
    if (j.success !== true && j.success !== "true") throw graphError(200, { error: { message: "Meta didn't confirm the catalog setting" } });
  }
}

export interface WaBatchResult {
  handles: string[];
  /** Items Meta refused, with its words. */
  errors: Array<{ retailerId: string; message: string }>;
}

/** Sends up to WA_CATALOG_BATCH_MAX changes; UPDATE adds an item that isn't there yet (allow_upsert). */
export async function waCatalogBatch(fetchImpl: Fetch, token: string, catalogId: string, requests: WaCatalogRequest[], base = GRAPH_BASE): Promise<WaBatchResult> {
  if (requests.length > WA_CATALOG_BATCH_MAX) throw new Error(`At most ${WA_CATALOG_BATCH_MAX} catalog changes at once`);
  const j = await graph(fetchImpl, token, "POST", `${encodeURIComponent(catalogId)}/items_batch`, { item_type: "PRODUCT_ITEM", allow_upsert: true, requests }, base);
  const handles = Array.isArray(j.handles) ? j.handles.filter((h): h is string => typeof h === "string") : [];
  const errors: WaBatchResult["errors"] = [];
  for (const v of Array.isArray(j.validation_status) ? (j.validation_status as Array<Record<string, unknown>>) : []) {
    const retailerId = typeof v.retailer_id === "string" ? v.retailer_id : "";
    for (const e of Array.isArray(v.errors) ? (v.errors as Array<Record<string, unknown>>) : [])
      errors.push({ retailerId, message: typeof e.message === "string" ? e.message : "Refused by Meta" });
  }
  return { handles, errors };
}

/** An order from the catalog (webhook message type "order"). Meta's item_price is kept as sent: its units aren't stated. */
export interface WaOrder {
  catalogId: string;
  text: string | null;
  items: Array<{ retailerId: string; quantity: number; price: number | null; currency: string | null }>;
}

export function waParseOrder(raw: unknown): WaOrder | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.catalog_id !== "string" || !o.catalog_id) return null;
  const items: WaOrder["items"] = [];
  for (const r of Array.isArray(o.product_items) ? (o.product_items as unknown[]) : []) {
    const p = (r ?? {}) as Record<string, unknown>;
    const q = typeof p.quantity === "number" ? p.quantity : typeof p.quantity === "string" ? Number(p.quantity) : NaN;
    if (typeof p.product_retailer_id !== "string" || !p.product_retailer_id || !Number.isInteger(q) || q < 1) continue;
    const price = typeof p.item_price === "number" ? p.item_price : typeof p.item_price === "string" && p.item_price.trim() !== "" ? Number(p.item_price) : null;
    items.push({ retailerId: p.product_retailer_id, quantity: q, price: price !== null && Number.isFinite(price) ? price : null, currency: typeof p.currency === "string" ? p.currency : null });
  }
  return { catalogId: o.catalog_id, text: typeof o.text === "string" && o.text.trim() ? o.text : null, items };
}
