// A salon's own Meta app (Phase 18C): instead of the platform's Embedded Signup, the owner pastes the App ID and App
// secret of a Meta app they own, a permanent System User token, and their WhatsApp Business Account and phone number
// ids. Only Graph endpoints already used here or in Meta's docs:
// - GET /debug_token?input_token=<token>&access_token=<app id>|<app secret> (Graph API reference "Debug Token"; the
//   same call Lead Ads makes, apps/api/src/modules/leads/meta-leads.graph.ts): whether the token is valid, which app it
//   was issued to and its scopes. A wrong App secret makes the app token itself invalid (Meta's error 190 or 101);
// - GET /{phone-number-id}?fields=display_phone_number,verified_name,quality_rating (…/manage-phone-numbers): the token
//   can read the number;
// - GET /{waba-id}/phone_numbers (onboard.ts waPhoneNumbers): the number is in that account;
// - POST /{waba-id}/subscribed_apps (waSubscribeApp) with the salon's token: the salon's app gets the account's webhooks;
// - POST /{phone-number-id}/register (waRegisterNumber) only when the owner gives a PIN (see whatsapp.service.ts).
// The salon's app sends its webhooks to its own callback URL (the per-salon hook), signed with its own App secret.
import { call, type Fetch } from "@salon/channels";
import { GRAPH_BASE, GRAPH_VERSION, graph, graphError } from "./cloud";
import type { MetaApp } from "./onboard";

/** The permissions a System User token needs for the Cloud API and the account's templates, Flows and numbers. */
export const WA_REQUIRED_SCOPES = ["whatsapp_business_messaging", "whatsapp_business_management"] as const;

/** The webhook fields the salon subscribes its app to: what the platform hook handles for a number (webhook.ts). */
export const WA_OWN_APP_FIELDS = ["messages", "message_template_status_update", "phone_number_quality_update", "account_update", "user_preferences"] as const;

export interface WaTokenCheck {
  isValid: boolean;
  appId: string | null;
  scopes: string[];
}

/** debug_token with the salon's app token (<app id>|<app secret>): valid, whose app, which scopes. */
export async function waDebugToken(fetchImpl: Fetch, app: MetaApp, inputToken: string, base = GRAPH_BASE): Promise<WaTokenCheck> {
  const q = new URLSearchParams({ input_token: inputToken, access_token: `${app.appId}|${app.appSecret}` });
  const { status, json } = await call(fetchImpl, "WhatsApp", `${base}/${GRAPH_VERSION}/debug_token?${q}`, { method: "GET" });
  if (status >= 400 || !json || typeof json !== "object") throw graphError(status, json);
  const d = ((json as { data?: unknown }).data ?? {}) as { app_id?: unknown; is_valid?: unknown; scopes?: unknown };
  return {
    isValid: d.is_valid === true,
    appId: typeof d.app_id === "string" ? d.app_id : typeof d.app_id === "number" ? String(d.app_id) : null,
    scopes: Array.isArray(d.scopes) ? d.scopes.filter((x): x is string => typeof x === "string") : [],
  };
}

export interface WaPhoneNumberInfo {
  id: string;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
}

/** One number, read with the token (the fields Meta's "Manage phone numbers" page shows). */
export async function waPhoneNumber(fetchImpl: Fetch, token: string, phoneNumberId: string, base = GRAPH_BASE): Promise<WaPhoneNumberInfo> {
  const j = await graph(fetchImpl, token, "GET", `${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name,quality_rating`, undefined, base);
  return {
    id: typeof j.id === "string" ? j.id : phoneNumberId,
    displayPhoneNumber: typeof j.display_phone_number === "string" ? j.display_phone_number : null,
    verifiedName: typeof j.verified_name === "string" ? j.verified_name : null,
    qualityRating: typeof j.quality_rating === "string" ? j.quality_rating : null,
  };
}
