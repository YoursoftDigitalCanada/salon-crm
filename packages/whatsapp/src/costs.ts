// WhatsApp message costs (PLAN.md review log #71), from Meta's docs read 2026-12-08:
// …/whatsapp/pricing (charges are per delivered message, by category and market; rates are only in Meta's downloadable
// rate cards, so none are kept here), …/whatsapp/cloud-api/webhooks/payloads/statuses (statuses[].pricing:
// { pricing_model, type: regular | free_customer_service | free_entry_point | free_group_customer_service, category })
// and …/whatsapp/business-management-api/analytics#pricing-analytics:
//   GET /<WABA_ID>?fields=pricing_analytics.start(<unix>).end(<unix>).granularity(DAILY).metric_types(COST,VOLUME)
//       .dimensions(PRICING_CATEGORY,PRICING_TYPE)
//   → { pricing_analytics: { data: [ { data_points: [ { start, end, pricing_type, pricing_category, volume, cost } ] } ] } }
// with cost "in your Messaging account's currency" (the WABA's `currency` field). The docs show cost as a decimal
// (e.g. 0.0232), so it is read as major units.
import { GRAPH_BASE, graph } from "./cloud";
import type { Fetch } from "@salon/channels";

/** Our four message categories (wa_message_costs.category). */
export type WaCostCategory = "marketing" | "utility" | "authentication" | "service";

/** Meta's pricing category → ours; null for one we don't know (logged and skipped, never guessed). */
export function waCostCategory(meta: string): WaCostCategory | null {
  const c = meta.toLowerCase();
  if (c === "marketing" || c === "marketing_lite" || c === "referral_conversion" || c === "group_marketing") return "marketing";
  if (c === "utility" || c === "group_utility") return "utility";
  if (c === "authentication" || c === "authentication-international" || c === "authentication_international") return "authentication";
  if (c === "service" || c === "group_service") return "service";
  return null;
}

/** Meta charges a message only when its pricing type is "regular"; the free_* types are free. */
export const waBillable = (type: string) => type.toLowerCase() === "regular";

export interface WaCostPoint {
  /** The UTC day the point covers (YYYY-MM-DD). */
  day: string;
  category: string;
  pricingType: string;
  volume: number;
  /** Major units of `currency`. */
  cost: number;
}

export interface WaPricing {
  currency: string | null;
  points: WaCostPoint[];
}

const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : 0);

/** Meta's daily charges for a WABA between two instants, by pricing category and type, plus the account's currency. */
export async function waPricingAnalytics(fetchImpl: Fetch, token: string, wabaId: string, from: Date, to: Date, base = GRAPH_BASE): Promise<WaPricing> {
  const start = Math.floor(from.getTime() / 1000);
  const end = Math.floor(to.getTime() / 1000);
  const fields = `currency,pricing_analytics.start(${start}).end(${end}).granularity(DAILY).metric_types(COST,VOLUME).dimensions(PRICING_CATEGORY,PRICING_TYPE)`;
  const j = await graph(fetchImpl, token, "GET", `${encodeURIComponent(wabaId)}?fields=${fields}`, undefined, base);
  const pa = (j.pricing_analytics ?? {}) as { data?: unknown };
  const points: WaCostPoint[] = [];
  for (const d of Array.isArray(pa.data) ? pa.data : []) {
    const dps = (d as { data_points?: unknown }).data_points;
    for (const raw of Array.isArray(dps) ? dps : []) {
      const p = raw as Record<string, unknown>;
      const s = num(p.start);
      if (!s || typeof p.pricing_category !== "string" || typeof p.pricing_type !== "string") continue;
      points.push({ day: new Date(s * 1000).toISOString().slice(0, 10), category: p.pricing_category, pricingType: p.pricing_type, volume: Math.max(0, Math.round(num(p.volume))), cost: Math.max(0, num(p.cost)) });
    }
  }
  return { currency: typeof j.currency === "string" ? j.currency : null, points };
}
