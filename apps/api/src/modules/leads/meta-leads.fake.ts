// CHANNELS_MODE=fake: answers as Meta's Graph API does for Lead Ads (Facebook Login's code exchange, the long-lived
// token, /me/accounts, the Page subscription), without the network, as apps/api/src/modules/channels/fake.ts does for
// WhatsApp. State is in Redis under FAKE_META_LEADS so the worker's stand-in (apps/worker/src/leads/fake-graph.ts) can
// read the same Pages, tokens and leads.
import { randomBytes, randomInt } from "node:crypto";
import type { Fetch } from "@salon/channels";
import { FAKE_META_LEADS, FAKE_META_LEADS_APP, type FakeMetaLead } from "@salon/shared";
import type { Redis } from "ioredis";

const answer = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const err = (status: number, code: number, message: string) => answer(status, { error: { message, type: "OAuthException", code, fbtrace_id: "fake" } });

export interface FakeToken {
  kind: "user" | "page";
  /** Defaults: the stand-in's app and every Lead Ads permission (a test can set others for /debug_token). */
  appId?: string;
  scopes?: string[];
  /** A Page's tasks default to ADVERTISE and ANALYZE. */
  pages?: Array<{ id: string; name: string; tasks?: string[] }>;
  pageId?: string;
}

const ALL_SCOPES = ["pages_show_list", "pages_read_engagement", "pages_manage_metadata", "leads_retrieval", "ads_management"];

export function fakeMetaLeadsGraph(redis: Redis): Fetch {
  const P = FAKE_META_LEADS;
  const issue = async (t: FakeToken, prefix: string) => {
    const token = `${prefix}${randomBytes(9).toString("hex")}`;
    await redis.set(`${P}token:${token}`, JSON.stringify(t), "EX", 7 * 86_400);
    return token;
  };
  return async (url, init) => {
    const u = new URL(url);
    if (u.hostname !== "graph.facebook.com") return answer(404, {});
    const parts = u.pathname.split("/").slice(2); // drop "" and the version
    if (parts[0] === "oauth" && parts[1] === "access_token") {
      const code = u.searchParams.get("code");
      if (code) {
        const raw = await redis.get(`${P}code:${code}`);
        if (!raw) return err(400, 100, "Invalid verification code format.");
        await redis.del(`${P}code:${code}`);
        const pages = JSON.parse(raw) as Array<{ id: string; name: string }>;
        return answer(200, { access_token: await issue({ kind: "user", pages }, "EAAfakeU"), token_type: "bearer", expires_in: 5183 });
      }
      const short = u.searchParams.get("fb_exchange_token") ?? "";
      const t = await redis.get(`${P}token:${short}`);
      if (!t) return err(400, 190, "Invalid OAuth access token - Cannot parse access token");
      return answer(200, { access_token: await issue(JSON.parse(t) as FakeToken, "EAAfakeL"), token_type: "bearer", expires_in: 5_184_000 });
    }
    if (parts[0] === "debug_token") {
      // As Graph's GET /debug_token: the app's token (<app id>|<app secret>) inspects a user token.
      if (u.searchParams.get("access_token") !== `${FAKE_META_LEADS_APP.appId}|${FAKE_META_LEADS_APP.appSecret}`) return err(400, 190, "Invalid OAuth access token signature.");
      const input = u.searchParams.get("input_token") ?? "";
      const rec = input ? await redis.get(`${P}token:${input}`) : null;
      if (!rec) return answer(200, { data: { is_valid: false, scopes: [], error: { code: 190, message: "Invalid OAuth access token.", subcode: 0 } } });
      const t = JSON.parse(rec) as FakeToken;
      return answer(200, { data: { app_id: t.appId ?? FAKE_META_LEADS_APP.appId, type: "USER", application: "Salon CRM (fake)", is_valid: true, scopes: t.scopes ?? ALL_SCOPES, user_id: "10000000000000" } });
    }
    const token = (init?.headers?.authorization ?? "").replace(/^Bearer /, "");
    const raw = token ? await redis.get(`${P}token:${token}`) : null;
    if (!raw) return err(401, 190, "Invalid OAuth access token - Cannot parse access token");
    const t = JSON.parse(raw) as FakeToken;
    if (parts[0] === "me" && parts[1] === "accounts" && t.kind === "user") {
      // Cursor paging as Graph's: limit (at most 100), `after`, and paging.next while there are more.
      const limit = Math.min(Math.max(Number(u.searchParams.get("limit")) || 25, 1), 100);
      const from = Number(u.searchParams.get("after") ?? 0) || 0;
      const all = t.pages ?? [];
      const data = [];
      for (const p of all.slice(from, from + limit))
        data.push({ id: p.id, name: p.name, access_token: await issue({ kind: "page", pageId: p.id }, `EAAfakeP${p.id}x`), tasks: p.tasks ?? ["ADVERTISE", "ANALYZE"] });
      const next = new URL(u);
      next.searchParams.set("after", String(from + limit));
      return answer(200, { data, paging: { cursors: { before: String(from), after: String(from + limit) }, ...(from + limit < all.length ? { next: next.toString() } : {}) } });
    }
    if (parts[1] === "subscribed_apps" && t.kind === "page" && parts[0] === t.pageId) {
      if (init?.method === "POST") {
        if (u.searchParams.get("subscribed_fields") !== "leadgen") return err(400, 100, "Invalid parameter");
        await redis.set(`${P}subscribed:${t.pageId}`, "1");
        return answer(200, { success: true });
      }
      if (init?.method === "DELETE") {
        await redis.del(`${P}subscribed:${t.pageId}`);
        return answer(200, { success: true });
      }
    }
    return err(400, 100, "Unsupported request");
  };
}

/** POST /dev/meta-leads/signup: what Facebook Login would hand the page back: a code, and the person's Pages. */
export async function fakeMetaSignup(redis: Redis, pageName?: string) {
  const pageId = `10${randomInt(100_000_000, 999_999_999)}${randomInt(10, 99)}`;
  const code = `AQDfake${randomBytes(12).toString("hex")}`;
  const pages = [{ id: pageId, name: pageName ?? "Test salon page" }];
  await redis.set(`${FAKE_META_LEADS}code:${code}`, JSON.stringify(pages), "EX", 300);
  return { code, pages };
}

/** POST /dev/meta-leads/lead: a person fills in a Lead Ads form on the Page; returns the webhook Meta would send. */
export async function fakeMetaLead(redis: Redis, d: { pageId: string; fields: Record<string, string>; leadgenId?: string; failTimes?: number }) {
  const id = d.leadgenId ?? `${Date.now()}${randomInt(100, 999)}`;
  const formId = "900000000000001";
  const created = new Date();
  const lead: FakeMetaLead = {
    id,
    pageId: d.pageId,
    formId,
    created_time: created.toISOString().replace(/\.\d{3}Z$/, "+0000"),
    field_data: Object.entries(d.fields).map(([name, v]) => ({ name, values: [v] })),
  };
  await redis.set(`${FAKE_META_LEADS}lead:${id}`, JSON.stringify(lead), "EX", 86_400);
  if (d.failTimes) await redis.set(`${FAKE_META_LEADS}fail:${id}`, String(d.failTimes), "EX", 3600);
  const time = Math.floor(created.getTime() / 1000);
  return {
    leadgenId: id,
    webhook: { object: "page", entry: [{ id: d.pageId, time, changes: [{ field: "leadgen", value: { leadgen_id: id, page_id: d.pageId, form_id: formId, adgroup_id: "0", ad_id: "0", created_time: time } }] }] },
  };
}

/** POST /dev/meta-leads/expire: the Page's tokens stop working (the person changed their password, left the Page…). */
export async function fakeMetaExpire(redis: Redis, pageId: string) {
  await redis.set(`${FAKE_META_LEADS}expired:${pageId}`, "1", "EX", 86_400);
}
