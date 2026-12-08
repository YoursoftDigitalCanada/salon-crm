// Embedded Signup onboarding, as a Tech Provider, from Meta's docs read 2026-12-08 (PLAN.md review log #54;
// …/whatsapp/embedded-signup/implementation and …/onboarding-customers-as-a-tech-provider). The salon finishes Meta's
// popup in our page; the page gets back an exchangeable code (valid 5 minutes) and the new WABA and phone number ids.
// Then, server to server: 1) GET /oauth/access_token?client_id&client_secret&code → { access_token } (the salon's
// business token); 2) POST /{waba-id}/subscribed_apps → { success: true } (its webhooks come to our app);
// 3) POST /{phone-number-id}/register { messaging_product: "whatsapp", pin } → { success: true } (Cloud API use, with a
// 6-digit two-step PIN; must happen within 14 days of signup). GET /{waba-id}/phone_numbers gives the number's
// display_phone_number, verified_name and quality_rating (…/solution-providers/manage-phone-numbers).
import { randomInt } from "node:crypto";
import { call, type Fetch } from "@salon/channels";
import { GRAPH_BASE, GRAPH_VERSION, graph, graphError } from "./cloud";

export interface MetaApp {
  appId: string;
  appSecret: string;
}

/** Step 1: the code from the popup for the salon's business token. */
export async function waExchangeCode(fetchImpl: Fetch, app: MetaApp, code: string, base = GRAPH_BASE): Promise<string> {
  const q = new URLSearchParams({ client_id: app.appId, client_secret: app.appSecret, code });
  const { status, json } = await call(fetchImpl, "WhatsApp", `${base}/${GRAPH_VERSION}/oauth/access_token?${q}`, { method: "GET" });
  const token = ((json ?? {}) as { access_token?: unknown }).access_token;
  if (status < 400 && typeof token === "string" && token) return token;
  throw graphError(status, json);
}

const succeeded = (j: Record<string, unknown>, what: string) => {
  if (j.success !== true && j.success !== "true") throw graphError(200, { error: { message: `${what} was not confirmed` } });
};

/** Step 2: our app gets the salon's WABA webhooks. */
export async function waSubscribeApp(fetchImpl: Fetch, token: string, wabaId: string, base = GRAPH_BASE) {
  succeeded(await graph(fetchImpl, token, "POST", `${encodeURIComponent(wabaId)}/subscribed_apps`, undefined, base), "Subscribing to the account");
}

/** A new two-step verification PIN: 6 digits. */
export const waNewPin = () => String(randomInt(0, 1_000_000)).padStart(6, "0");

/** Step 3: the number is registered for Cloud API use with that PIN. */
export async function waRegisterNumber(fetchImpl: Fetch, token: string, phoneNumberId: string, pin: string, base = GRAPH_BASE) {
  if (!/^\d{6}$/.test(pin)) throw new Error("The WhatsApp PIN is 6 digits");
  succeeded(await graph(fetchImpl, token, "POST", `${encodeURIComponent(phoneNumberId)}/register`, { messaging_product: "whatsapp", pin }, base), "Registering the number");
}

export interface WaPhoneNumber {
  id: string;
  displayPhoneNumber: string;
  verifiedName: string | null;
  qualityRating: string | null;
}

/** The WABA's numbers, as shown in WhatsApp Manager. */
export async function waPhoneNumbers(fetchImpl: Fetch, token: string, wabaId: string, base = GRAPH_BASE): Promise<WaPhoneNumber[]> {
  const j = await graph(fetchImpl, token, "GET", `${encodeURIComponent(wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating`, undefined, base);
  const data = Array.isArray(j.data) ? (j.data as Array<Record<string, unknown>>) : [];
  return data
    .filter((d) => typeof d.id === "string" && typeof d.display_phone_number === "string")
    .map((d) => ({
      id: d.id as string,
      displayPhoneNumber: d.display_phone_number as string,
      verifiedName: typeof d.verified_name === "string" ? d.verified_name : null,
      qualityRating: typeof d.quality_rating === "string" ? d.quality_rating : null,
    }));
}

/** A number's health for sending (review log #70): its quality rating and the portfolio's messaging limit. Meta
 * deprecated `messaging_limit_tier` for `whatsapp_business_manager_messaging_limit` (…/whatsapp/messaging-limits). */
export interface WaNumberHealth {
  qualityRating: string | null;
  messagingLimit: string | null;
}
export async function waNumberHealth(fetchImpl: Fetch, token: string, phoneNumberId: string, base = GRAPH_BASE): Promise<WaNumberHealth> {
  const j = await graph(fetchImpl, token, "GET", `${encodeURIComponent(phoneNumberId)}?fields=quality_rating,whatsapp_business_manager_messaging_limit`, undefined, base);
  return {
    qualityRating: typeof j.quality_rating === "string" ? j.quality_rating : null,
    messagingLimit: typeof j.whatsapp_business_manager_messaging_limit === "string" ? j.whatsapp_business_manager_messaging_limit : null,
  };
}
