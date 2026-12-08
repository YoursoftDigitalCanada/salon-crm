// Facebook / Instagram Lead Ads, from Meta's docs read 2026-12-09 (Phase 14):
// - Webhooks for Pages, field `leadgen` (developers.facebook.com/docs/graph-api/webhooks/getting-started/webhooks-for-leadgen):
//   the notification is { object: "page", entry: [{ id: <page id>, time, changes: [{ field: "leadgen", value:
//   { leadgen_id, page_id, form_id, adgroup_id, ad_id, created_time } }] }] }; one notification can carry several
//   changes. The app is installed on the Page with POST /{page-id}/subscribed_apps?subscribed_fields=leadgen and a Page
//   access token from someone who can ADVERTISE on the Page (permissions leads_retrieval, pages_manage_metadata,
//   pages_show_list, pages_read_engagement, ads_management). The page shows the ids as numbers in its sample: we take
//   numbers or strings.
// - Verification and signatures are the same as every Graph webhook (as WhatsApp's: hub.challenge / hub.verify_token,
//   X-Hub-Signature-256 = HMAC-SHA256 of the raw body with the app secret): packages/whatsapp's waVerifyChallenge and
//   waVerifySignature are reused.
// - Page tokens (developers.facebook.com/docs/pages-api/getting-started): GET /me/accounts → { data: [{ id, name,
//   access_token, tasks }] }. Long-lived tokens (developers.facebook.com/docs/facebook-login/guides/access-tokens/
//   get-long-lived): GET /oauth/access_token?grant_type=fb_exchange_token&client_id&client_secret&fb_exchange_token →
//   a ~60-day user token; the Page tokens read with it "do not have an expiration date" (they can still be invalidated).
// The Graph version is the repo's (packages/whatsapp GRAPH_VERSION); the retrieval guide's examples show v27.0.
import { call, ChannelError, type Fetch } from "@salon/channels";
import { GRAPH_BASE, GRAPH_VERSION, graphError, type MetaApp, waExchangeCode } from "@salon/whatsapp";

export { GRAPH_VERSION };

export interface LeadgenChange {
  pageId: string;
  leadgenId: string;
  formId: string | null;
  createdTime: number | null;
}

const idOf = (v: unknown): string | null => (typeof v === "string" && /^\d{1,32}$/.test(v) ? v : typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? String(v) : null);

/** The leadgen changes in a Page webhook (anything else is skipped). */
export function parseLeadgenWebhook(body: unknown): LeadgenChange[] {
  const b = (body ?? {}) as { object?: unknown; entry?: unknown };
  if (b.object !== "page" || !Array.isArray(b.entry)) return [];
  const out: LeadgenChange[] = [];
  for (const e of b.entry as Array<{ id?: unknown; changes?: unknown }>) {
    if (!Array.isArray(e?.changes)) continue;
    for (const c of e.changes as Array<{ field?: unknown; value?: Record<string, unknown> }>) {
      if (c?.field !== "leadgen" || !c.value) continue;
      const pageId = idOf(c.value.page_id) ?? idOf(e.id);
      const leadgenId = idOf(c.value.leadgen_id);
      if (!pageId || !leadgenId) continue;
      const created = c.value.created_time;
      out.push({ pageId, leadgenId, formId: idOf(c.value.form_id), createdTime: typeof created === "number" && Number.isFinite(created) ? created : null });
    }
  }
  return out;
}

/**
 * Facebook Login's code → a user token (the same exchange as WhatsApp's Embedded Signup), or the short-lived user token
 * the JavaScript SDK's FB.login returned → a long-lived one (GET /oauth/access_token?grant_type=fb_exchange_token, Meta's
 * "Long-Lived Access Tokens" guide); Page tokens read with a long-lived user token don't expire.
 */
export async function metaUserToken(fetchImpl: Fetch, app: MetaApp, from: { code?: string; accessToken?: string }, base = GRAPH_BASE): Promise<string> {
  const short = from.accessToken ?? (await waExchangeCode(fetchImpl, app, from.code ?? "", base));
  const q = new URLSearchParams({ grant_type: "fb_exchange_token", client_id: app.appId, client_secret: app.appSecret, fb_exchange_token: short });
  const { status, json } = await call(fetchImpl, "Facebook", `${base}/${GRAPH_VERSION}/oauth/access_token?${q}`, { method: "GET" });
  const token = ((json ?? {}) as { access_token?: unknown }).access_token;
  if (status < 400 && typeof token === "string" && token) return token;
  throw graphError(status, json);
}

export interface MetaPage {
  id: string;
  name: string;
  accessToken: string;
  /** What the person may do on the Page (Pages API "tasks": ADVERTISE, ANALYZE, CREATE_CONTENT, MESSAGING, MODERATE, MANAGE). */
  tasks: string[];
}

/** At most this many /me/accounts pages are followed (100 Pages each). */
export const META_PAGES_MAX_PAGES = 20;

/**
 * The Pages the person manages, with their Page tokens and tasks: limit=100 and Meta's cursor paging (paging.next, a
 * full URL on graph.facebook.com; Graph API "Paginated Results" guide) followed to the end (Phase 14 review).
 */
export async function metaPages(fetchImpl: Fetch, userToken: string, base = GRAPH_BASE): Promise<MetaPage[]> {
  const out: MetaPage[] = [];
  let url: string | null = `${base}/${GRAPH_VERSION}/me/accounts?fields=id,name,access_token,tasks&limit=100`;
  for (let n = 0; url && n < META_PAGES_MAX_PAGES; n++) {
    const { status, json } = await call(fetchImpl, "Facebook", url, { method: "GET", headers: { authorization: `Bearer ${userToken}` } });
    if (status >= 400 || !json || typeof json !== "object") throw graphError(status, json);
    const j = json as { data?: unknown; paging?: { next?: unknown } };
    const data = Array.isArray(j.data) ? (j.data as Array<Record<string, unknown>>) : [];
    for (const d of data) {
      const id = idOf(d.id);
      if (!id || typeof d.access_token !== "string") continue;
      const tasks = Array.isArray(d.tasks) ? d.tasks.filter((t): t is string => typeof t === "string") : [];
      out.push({ id, name: typeof d.name === "string" ? d.name : id, accessToken: d.access_token, tasks });
    }
    const next = typeof j.paging?.next === "string" ? j.paging.next : null;
    // Only ever back to the Graph API's own host (the token goes with it).
    url = next && new URL(next).host === new URL(base).host && data.length ? next : null;
  }
  return out;
}

/** Leads are read with a Page token from someone who can ADVERTISE on the Page (Meta's Lead Ads webhooks guide). */
export const canReadLeads = (p: MetaPage) => p.tasks.includes("ADVERTISE");

/** The permissions a user token must carry for Lead Ads: reading leads and installing the app on the Page. */
export const META_LEADS_REQUIRED_SCOPES = ["leads_retrieval", "pages_manage_metadata"] as const;

export interface MetaTokenCheck {
  isValid: boolean;
  appId: string | null;
  scopes: string[];
}

/**
 * Who a user token was issued to: GET /debug_token?input_token=<token> with the app's token (Graph API reference
 * "Debug Token", read 2026-12-09: the answer is { data: { app_id, is_valid, scopes, ... } }; an app token may be passed
 * as access_token=<app id>|<app secret>, Meta's "Access Tokens" guide). The `data` wrapper is how the reference names
 * the result; its example body is to be confirmed against a live answer.
 */
export async function metaDebugToken(fetchImpl: Fetch, app: MetaApp, inputToken: string, base = GRAPH_BASE): Promise<MetaTokenCheck> {
  const q = new URLSearchParams({ input_token: inputToken, access_token: `${app.appId}|${app.appSecret}` });
  const { status, json } = await call(fetchImpl, "Facebook", `${base}/${GRAPH_VERSION}/debug_token?${q}`, { method: "GET" });
  if (status >= 400 || !json || typeof json !== "object") throw graphError(status, json);
  const d = ((json as { data?: unknown }).data ?? {}) as { app_id?: unknown; is_valid?: unknown; scopes?: unknown };
  return {
    isValid: d.is_valid === true,
    appId: typeof d.app_id === "string" ? d.app_id : typeof d.app_id === "number" ? String(d.app_id) : null,
    scopes: Array.isArray(d.scopes) ? d.scopes.filter((x): x is string => typeof x === "string") : [],
  };
}

/** Installs our app on the Page for its leadgen webhooks. */
export async function metaSubscribePage(fetchImpl: Fetch, pageToken: string, pageId: string, base = GRAPH_BASE): Promise<void> {
  const { status, json } = await call(fetchImpl, "Facebook", `${base}/${GRAPH_VERSION}/${encodeURIComponent(pageId)}/subscribed_apps?subscribed_fields=leadgen`, {
    method: "POST",
    headers: { authorization: `Bearer ${pageToken}` },
  });
  const ok = (json as { success?: unknown } | null)?.success;
  if (status >= 400 || (ok !== true && ok !== "true")) throw status >= 400 ? graphError(status, json) : new ChannelError("Facebook did not confirm the Page subscription", false);
}

/** Lets go of the Page (DELETE /{page-id}/subscribed_apps: the docs read show only POST and GET on this edge, so the
 * DELETE is to be confirmed); a refusal is not fatal: the salon is disconnecting. */
export async function metaUnsubscribePage(fetchImpl: Fetch, pageToken: string, pageId: string, base = GRAPH_BASE): Promise<void> {
  await call(fetchImpl, "Facebook", `${base}/${GRAPH_VERSION}/${encodeURIComponent(pageId)}/subscribed_apps`, { method: "DELETE", headers: { authorization: `Bearer ${pageToken}` } });
}
