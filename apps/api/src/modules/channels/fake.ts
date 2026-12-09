import { createHash, randomInt, randomUUID } from "node:crypto";
import { type BytesFetch, type MediaFetch, WA_UPLOAD_TYPES } from "@salon/whatsapp";
import type { Fetch } from "@salon/channels";
import type { Redis } from "ioredis";

export const FAKE_BOX = "dev:channels";
/**
 * The stand-in's broken salon senders (Phase 18B): from-address → "auth" (the password or key stopped working),
 * "unreachable" (the server is down) or "ambiguous" (the connection dropped after the message was handed over).
 * Set with POST /dev/mail/sender-down; sends from that address then fail that way, as real ones would.
 */
export const FAKE_MAIL_DOWN = "dev:mail:down:";
/** The stand-in's WhatsApp accounts, made by POST /dev/whatsapp/signup (what Meta's popup would create): code → ids. */
export const FAKE_WA = "dev:wa:signup:";

export interface FakeWaSignup {
  code: string;
  wabaId: string;
  phoneNumberId: string;
  displayNumber: string;
  verifiedName: string;
  /** A number from the WhatsApp Business app (review log #73): registered already, so not registered again. */
  coexistence?: boolean;
  /** A salon's own Meta app (Phase 18C, POST /dev/whatsapp/own-app): the app its token was issued to, and its scopes. */
  appId?: string;
  scopes?: string[];
  /** The number was moved out of the account (still readable by id, not listed in the account's numbers). */
  notInAccount?: boolean;
}

/** What the stand-in kept: one call that would have gone to a provider. */
export interface FakeCall {
  provider: "telegram" | "viber" | "twilio" | "msg91" | "whatsapp" | "resend" | "smtp";
  method: string;
  /** The bot or account it was for (the Telegram bot id, the Twilio account SID, the Viber token's last 4, the MSG91 template id). */
  account: string;
  body: Record<string, unknown>;
  at: string;
}

const answer = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

/**
 * CHANNELS_MODE=fake: answers as Telegram, Viber and Twilio do, without the network, and keeps every call in Redis
 * (GET /dev/channels) so tests and the dev outbox can see what would have been sent. A bot token whose secret part
 * starts with "rejected", or a Twilio auth token or MSG91 authkey of all zeros, is refused as a wrong one would be, so that path can be tried.
 * Telegram messages to chat "429" are rate-limited (try again later) and to chat "403" refused as a bot the client
 * blocked (no point trying again), so the notification log's retries can be tried too.
 */
export function fakeChannels(redis: Redis): Fetch {
  const keep = async (c: Omit<FakeCall, "at">) => {
    await redis.multi().lpush(FAKE_BOX, JSON.stringify({ ...c, at: new Date().toISOString() })).ltrim(FAKE_BOX, 0, 499).exec();
  };
  return async (url, init) => {
    const u = new URL(url);
    const json = (): Record<string, unknown> => {
      try {
        return JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      } catch {
        return {};
      }
    };
    if (u.hostname === "api.telegram.org") {
      const [, botPart = "", method = ""] = u.pathname.split("/");
      const token = botPart.replace(/^bot/, "");
      const [id = "", secret = ""] = token.split(":");
      if (secret.startsWith("rejected")) return answer(401, { ok: false, error_code: 401, description: "Unauthorized" });
      const body = json();
      if (method === "getMe") return answer(200, { ok: true, result: { id: Number(id), is_bot: true, first_name: "Salon bot", username: `salon_${id}_bot` } });
      await keep({ provider: "telegram", method, account: id, body });
      if (method === "setWebhook") return answer(200, { ok: true, result: true, description: "Webhook was set" });
      if (method === "sendMessage" && body.chat_id === "429")
        return answer(429, { ok: false, error_code: 429, description: "Too Many Requests: retry after 30", parameters: { retry_after: 30 } });
      if (method === "sendMessage" && body.chat_id === "403")
        return answer(403, { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" });
      if (method === "sendMessage") return answer(200, { ok: true, result: { message_id: Math.floor(Math.random() * 1e9) } });
      return answer(404, { ok: false, error_code: 404, description: "Not Found" });
    }
    if (u.hostname === "chatapi.viber.com") {
      const token = init?.headers?.["x-viber-auth-token"] ?? "";
      if (token.startsWith("rejected")) return answer(200, { status: 2, status_message: "invalidAuthToken" });
      const method = u.pathname.split("/").pop() ?? "";
      const body = json();
      if (method === "get_account_info") return answer(200, { status: 0, status_message: "ok", name: "Salon bot", uri: `salon${token.slice(-4)}` });
      await keep({ provider: "viber", method, account: token.slice(-4), body });
      return answer(200, { status: 0, status_message: "ok", message_token: Date.now() });
    }
    if (u.hostname === "api.twilio.com") {
      const sid = decodeURIComponent(u.pathname.split("/")[3] ?? "");
      const auth = Buffer.from((init?.headers?.authorization ?? "").replace(/^Basic /, ""), "base64").toString();
      if (/^0+$/.test(auth.split(":")[1] ?? ""))
        return answer(401, { code: 20003, message: "Authenticate", status: 401 });
      // Phase 18A: the keys' check (the Account resource) and a number's (IncomingPhoneNumbers). Every number is in the
      // account but one ending in 9999, which isn't, so that path can be tried too. (Phase 18E's WhatsApp connect uses
      // the same Account check.)
      const own = /^\/2010-04-01\/Accounts\/([^/]+)\.json$/.exec(u.pathname);
      if ((init?.method ?? "POST") === "GET" && own) return answer(200, { sid: decodeURIComponent(own[1]!), friendly_name: "Salon (test mode)", status: "active", type: "Full" });
      if ((init?.method ?? "POST") === "GET" && u.pathname.endsWith("/IncomingPhoneNumbers.json")) {
        const e164 = u.searchParams.get("PhoneNumber") ?? "";
        const found = /^\+[1-9]\d{6,14}$/.test(e164) && !e164.endsWith("9999");
        const pn = `PN${createHash("sha256").update(`${sid}:${e164}`).digest("hex").slice(0, 32)}`;
        return answer(200, { incoming_phone_numbers: found ? [{ sid: pn, phone_number: e164, voice_url: null }] : [], page: 0, page_size: 20 });
      }
      const body = Object.fromEntries(new URLSearchParams(init?.body ?? ""));
      // Phase 18A: the owner's test call (Twilio's Call resource, as the worker's fakeTwilioCalls answers). A To ending
      // in 9999 is refused as Twilio refuses a number it can't call (error 21211), so that path can be tried.
      if (u.pathname.endsWith("/Calls.json")) {
        if ((body.To ?? "").endsWith("9999")) return answer(400, { code: 21211, message: `The 'To' number ${body.To} is not a valid phone number.`, status: 400 });
        await keep({ provider: "twilio", method: "Calls", account: sid, body });
        return answer(201, { sid: `CA${randomUUID().replace(/-/g, "")}`, status: "queued" });
      }
      await keep({ provider: "twilio", method: "Messages", account: sid, body });
      return answer(201, { sid: `SM${randomUUID().replace(/-/g, "")}`, status: "queued" });
    }
    // Phase 18E: a Messaging Service of the account (Fetch a Service resource). An all-zero SID is one Twilio doesn't have.
    if (u.hostname === "messaging.twilio.com" && (init?.method ?? "GET") === "GET") {
      const auth = Buffer.from((init?.headers?.authorization ?? "").replace(/^Basic /, ""), "base64").toString();
      if (/^0+$/.test(auth.split(":")[1] ?? "")) return answer(401, { code: 20003, message: "Authenticate", status: 401 });
      const sid = decodeURIComponent(u.pathname.split("/")[3] ?? "");
      if (!/^MG[0-9a-fA-F]{32}$/.test(sid) || /^MG0+$/.test(sid)) return answer(404, { code: 20404, message: `The requested resource /Services/${sid} was not found`, status: 404 });
      return answer(200, { sid, account_sid: auth.split(":")[0], friendly_name: "Salon messaging" });
    }
    if (u.hostname === "control.msg91.com" && u.pathname === "/api/v5/flow") {
      const body = json();
      // MSG91's reference shows only its success answer; a refusal here is our stand-in's, with its error 207's words.
      if (/^0+$/.test(init?.headers?.authkey ?? "")) return answer(401, { type: "error", message: "Invalid authentication key" });
      await keep({ provider: "msg91", method: "flow", account: String(body.template_id ?? ""), body });
      return answer(200, { type: "success", message: randomUUID().replace(/-/g, "").slice(0, 24) });
    }
    if (u.hostname === "api.resend.com") {
      // A salon's own Resend account (Phase 18B), as Resend's API reference shows it: errors are { statusCode, message,
      // name }. A key starting re_rejected is refused as an invalid one, re_restricted as a sending-only key (which
      // can't list domains). The account's domains: salon.test and example.com verified, pending.test not yet.
      const key = (init?.headers?.authorization ?? "").replace(/^Bearer /, "");
      const fail = (status: number, name: string, message: string) => answer(status, { statusCode: status, name, message });
      if (!key.startsWith("re_") || key.startsWith("re_rejected")) return fail(u.pathname === "/emails" ? 401 : 400, "validation_error", "API key is invalid");
      if (u.pathname === "/domains" && (init?.method ?? "GET") === "GET") {
        if (key.startsWith("re_restricted")) return fail(401, "restricted_api_key", "This API key is restricted to only send emails.");
        const domain = (name: string, status: string) => ({ id: randomUUID(), name, status, created_at: "2026-12-01 10:00:00.000000+00", region: "us-east-1", capabilities: { sending: status === "verified" ? "enabled" : "disabled", receiving: "disabled" } });
        return answer(200, { object: "list", has_more: false, data: [domain("salon.test", "verified"), domain("example.com", "verified"), domain("pending.test", "not_started")] });
      }
      if (u.pathname === "/emails" && init?.method === "POST") {
        const body = json();
        const from = String(body.from ?? "");
        const fromEmail = (/<([^>]+)>$/.exec(from)?.[1] ?? from).toLowerCase();
        const down = await redis.get(FAKE_MAIL_DOWN + fromEmail);
        if (down === "auth") return fail(401, "validation_error", "API key is invalid");
        if (down === "unreachable") return fail(503, "service_unavailable", "API is temporarily unavailable");
        if (down === "ambiguous") throw new Error("socket hang up");
        const domain = fromEmail.split("@")[1] ?? "";
        if (!["salon.test", "example.com"].includes(domain)) return fail(403, "validation_error", `The ${domain} domain is not verified. Please, add and verify your domain.`);
        const attachments = Array.isArray(body.attachments) ? (body.attachments as Array<{ filename?: string; content?: string }>).map((a) => ({ filename: a.filename, size: Buffer.byteLength(a.content ?? "", "base64") })) : [];
        await keep({ provider: "resend", method: "emails", account: fromEmail, body: { from, to: body.to, subject: body.subject, reply_to: body.reply_to ?? null, attachments, idempotencyKey: init?.headers?.["idempotency-key"] ?? null } });
        return answer(200, { id: randomUUID() });
      }
      return fail(404, "not_found", "The requested endpoint does not exist");
    }
    if (u.hostname === "graph.facebook.com") {
      // Meta's Graph API for WhatsApp, as its reference shows (PLAN.md review log #53-54). An error is Meta's shape.
      const err = (status: number, code: number, message: string) => answer(status, { error: { message, type: "OAuthException", code, fbtrace_id: "fake" } });
      const parts = u.pathname.split("/").slice(2); // drop "" and the version
      const auth = (init?.headers?.authorization ?? "").replace(/^Bearer /, "");
      if (parts[0] === "oauth" && parts[1] === "access_token") {
        const code = u.searchParams.get("code") ?? "";
        const raw = await redis.get(FAKE_WA + code);
        // An unknown, used or expired code is refused as Meta does (it lives 5 minutes, once).
        if (!raw) return err(400, 100, "Error validating verification code. Please make sure your redirect_uri is identical to the one you used in the OAuth dialog request");
        await redis.del(FAKE_WA + code);
        const s = JSON.parse(raw) as FakeWaSignup;
        await redis.set(`${FAKE_WA}token:EAAfake${s.wabaId}`, raw, "EX", 86_400);
        await keep({ provider: "whatsapp", method: "oauth/access_token", account: s.wabaId, body: { client_id: u.searchParams.get("client_id") } });
        return answer(200, { access_token: `EAAfake${s.wabaId}`, token_type: "bearer" });
      }
      if (parts[0] === "debug_token") {
        // As Graph's GET /debug_token (Phase 18C): the app's token (<app id>|<app secret>) inspects a token. An app the
        // stand-in doesn't know, or the wrong secret, is refused as Meta refuses a bad app token.
        const [appId = "", appSecret = ""] = (u.searchParams.get("access_token") ?? "").split("|");
        const secret = appId ? await redis.get(`${FAKE_WA}app:${appId}`) : null;
        if (!secret || secret !== appSecret) return err(400, 190, "Invalid OAuth access token signature.");
        const rec = await redis.get(`${FAKE_WA}token:${u.searchParams.get("input_token") ?? ""}`);
        if (!rec) return answer(200, { data: { is_valid: false, scopes: [], error: { code: 190, message: "Invalid OAuth access token.", subcode: 0 } } });
        const t = JSON.parse(rec) as FakeWaSignup;
        await keep({ provider: "whatsapp", method: "debug_token", account: appId, body: {} });
        return answer(200, {
          data: { app_id: t.appId ?? "100000000000001", type: "SYSTEM_USER", application: "Salon (fake)", is_valid: true, scopes: t.scopes ?? ["whatsapp_business_messaging", "whatsapp_business_management", "business_management"] },
        });
      }
      const known = auth ? await redis.get(`${FAKE_WA}token:${auth}`) : null;
      if (!known) return err(401, 190, "Invalid OAuth access token - Cannot parse access token");
      const s = JSON.parse(known) as FakeWaSignup;
      const [id = "", edge = ""] = parts;
      if (edge === "subscribed_apps" && id === s.wabaId && init?.method === "POST") {
        await keep({ provider: "whatsapp", method: "subscribed_apps", account: id, body: s.appId ? { app: s.appId } : {} });
        return answer(200, { success: true });
      }
      if (edge === "phone_numbers" && id === s.wabaId)
        return answer(200, { data: s.notInAccount ? [] : [{ id: s.phoneNumberId, display_phone_number: s.displayNumber, verified_name: s.verifiedName, quality_rating: "GREEN" }] });
      // The number's quality and messaging limit (review log #70): TIER_250 and GREEN until POST /dev/whatsapp/limit.
      if (!edge && id === s.phoneNumberId && (init?.method ?? "GET") === "GET") {
        const h = JSON.parse((await redis.get(`${FAKE_WA}health:${id}`)) ?? '{"limit":"TIER_250","quality":"GREEN"}') as { limit: string; quality: string };
        return answer(200, { id, display_phone_number: s.displayNumber, verified_name: s.verifiedName, quality_rating: h.quality, whatsapp_business_manager_messaging_limit: h.limit });
      }
      // The account's currency and Meta's daily charges (review log #71), from POST /dev/whatsapp/pricing; points whose
      // day starts inside the asked start()..end(), as Meta's pricing_analytics answers.
      if (!edge && id === s.wabaId && (init?.method ?? "GET") === "GET" && (u.searchParams.get("fields") ?? "").includes("pricing_analytics")) {
        const f = u.searchParams.get("fields") ?? "";
        const from = Number(/\.start\((\d+)\)/.exec(f)?.[1] ?? 0);
        const to = Number(/\.end\((\d+)\)/.exec(f)?.[1] ?? 0);
        const p = JSON.parse((await redis.get(`${FAKE_WA}pricing:${id}`)) ?? '{"currency":"USD","points":[]}') as { currency: string; points: Array<{ start: number }> };
        const points = p.points.filter((x) => x.start >= from && x.start < to).map((x) => ({ ...x, end: x.start + 86_400 }));
        return answer(200, { currency: p.currency, pricing_analytics: { data: [{ data_points: points }] }, id });
      }
      // The catalog and its items (review log #72). Any catalog id is the salon's, but one starting 404, which Meta
      // doesn't know. items_batch keeps each item by retailer id (UPDATE adds or replaces, DELETE removes) and refuses,
      // as Meta's validation_status, an item whose picture isn't a .jpg/.png/.webp or whose price isn't written "9.99 USD".
      if (edge === "whatsapp_commerce_settings" && id === s.phoneNumberId && init?.method === "POST") {
        await keep({ provider: "whatsapp", method: "whatsapp_commerce_settings", account: id, body: Object.fromEntries(u.searchParams) });
        return answer(200, { success: true });
      }
      if (/^\d{5,32}$/.test(id) && id !== s.wabaId && id !== s.phoneNumberId && !id.startsWith("404") && (edge === "" || edge === "items_batch")) {
        if (!edge && (init?.method ?? "GET") === "GET" && u.searchParams.get("fields") === "id,name") return answer(200, { id, name: "Salon shop" });
        if (edge === "items_batch" && init?.method === "POST") {
          const body = json() as { item_type?: string; requests?: Array<{ method: string; data: Record<string, unknown> }> };
          const box = `${FAKE_WA}catalog:${id}`;
          const status: Array<{ retailer_id: string; errors: Array<{ message: string }>; warnings: [] }> = [];
          for (const r of body.requests ?? []) {
            const rid = String(r.data.id ?? "");
            if (r.method === "DELETE") await redis.hdel(box, rid);
            else {
              const img = Array.isArray(r.data.image) ? (r.data.image as Array<{ url?: string }>)[0]?.url : undefined;
              if (!img || !/\.(jpe?g|png|webp)$/i.test(img)) status.push({ retailer_id: rid, errors: [{ message: "The image couldn't be downloaded" }], warnings: [] });
              else if (!/^\d+\.\d{2} [A-Z]{3}$/.test(String(r.data.price ?? ""))) status.push({ retailer_id: rid, errors: [{ message: "Invalid price" }], warnings: [] });
              else await redis.hset(box, rid, JSON.stringify(r.data));
            }
          }
          await redis.expire(box, 86_400);
          await keep({ provider: "whatsapp", method: "items_batch", account: id, body: { item_type: body.item_type, requests: (body.requests ?? []).map((r) => ({ method: r.method, id: r.data.id })) } });
          return answer(200, { handles: [`fake-handle-${Date.now()}`], validation_status: status });
        }
      }
      if (/^404\d+$/.test(id) && !edge && u.searchParams.get("fields") === "id,name") return err(400, 100, `Unsupported get request. Object with ID '${id}' does not exist, cannot be loaded due to missing permissions, or does not support this operation`);
      // The one-time copy of the WhatsApp Business app's contacts or chats (review log #73): only a coexistence number,
      // each kind once, as Meta takes it; answered with Meta's request id.
      if (edge === "smb_app_data" && id === s.phoneNumberId && init?.method === "POST") {
        const body = json();
        const kind = String(body.sync_type ?? "");
        if (!s.coexistence || !["smb_app_state_sync", "history"].includes(kind)) return err(400, 100, "Invalid parameter");
        if (!(await redis.set(`${FAKE_WA}appsync:${id}:${kind}`, "1", "EX", 86_400, "NX"))) return err(400, 100, "Invalid parameter");
        const requestId = `req_${randomUUID()}`;
        await keep({ provider: "whatsapp", method: "smb_app_data", account: id, body: { messaging_product: body.messaging_product, sync_type: kind, request_id: requestId } });
        return answer(200, { messaging_product: "whatsapp", request_id: requestId });
      }
      if (edge === "register" && id === s.phoneNumberId) {
        const body = json();
        await keep({ provider: "whatsapp", method: "register", account: id, body: { messaging_product: body.messaging_product, pinLength: String(body.pin ?? "").length } });
        return answer(200, { success: true });
      }
      // Templates, kept per account (hash field = template id). New ones are in review until POST /dev/whatsapp/template-review.
      const box = `${FAKE_WA}templates:${s.wabaId}`;
      if (edge === "message_templates" && id === s.wabaId && init?.method === "POST") {
        const body = json();
        const all = Object.values(await redis.hgetall(box)).map((r) => JSON.parse(r) as Record<string, unknown>);
        if (!/^[a-z0-9_]{1,512}$/.test(String(body.name ?? ""))) return err(400, 100, "Invalid parameter");
        if (all.some((t) => t.name === body.name && t.language === body.language)) return err(400, 100, "Content in This Language Already Exists");
        // 15 digits: Meta sends template ids as JSON numbers in its webhook, so they stay below 2^53.
        const tid = `${randomInt(100_000, 999_999)}${randomInt(100_000_000, 999_999_999)}`;
        await redis.hset(box, tid, JSON.stringify({ id: tid, name: body.name, language: body.language, category: body.category, components: body.components, status: "PENDING" }));
        await keep({ provider: "whatsapp", method: "message_templates", account: id, body });
        return answer(200, { id: tid, status: "PENDING", category: body.category });
      }
      if (edge === "message_templates" && id === s.wabaId && (init?.method ?? "GET") === "GET") {
        const all = Object.values(await redis.hgetall(box)).map((r) => JSON.parse(r) as Record<string, unknown>);
        return answer(200, { data: all, paging: { cursors: { before: "B", after: "A" } } });
      }
      if (edge === "message_templates" && id === s.wabaId && init?.method === "DELETE") {
        const tid = u.searchParams.get("hsm_id") ?? "";
        if (!(await redis.hdel(box, tid))) return err(400, 100, "Template not found");
        await keep({ provider: "whatsapp", method: "delete_template", account: id, body: { hsm_id: tid, name: u.searchParams.get("name") } });
        return answer(200, { success: true });
      }
      // Flows (review log #60): the number's public key, then Flows kept per account. Publishing needs a verified business
      // at Meta; the stand-in publishes at once.
      if (edge === "whatsapp_business_encryption" && id === s.phoneNumberId && init?.method === "POST") {
        const key = new URLSearchParams(init.body ?? "").get("business_public_key") ?? "";
        if (!/^-----BEGIN PUBLIC KEY-----/.test(key.trim())) return err(400, 100, "Invalid parameter: business_public_key");
        await redis.set(`${FAKE_WA}flowkey:${id}`, key);
        await keep({ provider: "whatsapp", method: "whatsapp_business_encryption", account: id, body: {} });
        return answer(200, { success: true });
      }
      const flows = `${FAKE_WA}flows`;
      if (edge === "flows" && id === s.wabaId && init?.method === "POST") {
        const body = json();
        let def: { version?: unknown; screens?: unknown };
        try {
          def = JSON.parse(String(body.flow_json ?? "")) as typeof def;
        } catch {
          return err(400, 100, "Invalid parameter: flow_json");
        }
        const errors = typeof def.version !== "string" || !Array.isArray(def.screens) || !def.screens.length ? [{ error: "INVALID_PROPERTY", message: "version and screens are required" }] : [];
        const fid = `${randomInt(100_000, 999_999)}${randomInt(100_000_000, 999_999_999)}`;
        await redis.hset(flows, fid, JSON.stringify({ id: fid, wabaId: id, name: body.name, endpoint: body.endpoint_uri, json: def, status: body.publish && !errors.length ? "PUBLISHED" : "DRAFT" }));
        await keep({ provider: "whatsapp", method: "flows", account: id, body: { name: body.name, categories: body.categories, endpoint_uri: body.endpoint_uri, publish: body.publish } });
        return answer(200, { id: fid, success: true, validation_errors: errors });
      }
      const flow = await redis.hget(flows, id);
      if (flow && (JSON.parse(flow) as { wabaId: string }).wabaId === s.wabaId) {
        const f = JSON.parse(flow) as Record<string, unknown>;
        if (edge === "publish" && init?.method === "POST") {
          await redis.hset(flows, id, JSON.stringify({ ...f, status: "PUBLISHED" }));
          return answer(200, { success: true });
        }
        if (!edge && (init?.method ?? "GET") === "GET") return answer(200, { id, status: f.status, validation_errors: [] });
      }
      if (!edge && init?.method === "POST") {
        const raw = await redis.hget(box, id);
        if (!raw) return err(400, 100, "Unsupported post request");
        const t = JSON.parse(raw) as Record<string, unknown>;
        if (t.status === "PENDING") return err(400, 100, "Template in review can't be edited");
        await redis.hset(box, id, JSON.stringify({ ...t, components: json().components, status: "PENDING" }));
        await keep({ provider: "whatsapp", method: "edit_template", account: id, body: json() });
        return answer(200, { success: true });
      }
      if (edge === "messages" && id === s.phoneNumberId) {
        const body = json();
        await keep({ provider: "whatsapp", method: "messages", account: id, body });
        // To a number (`to`) or to Meta's user id (`recipient`); a message names one of them.
        if (!body.to && !body.recipient) return err(400, 100, "Invalid parameter: to or recipient is required");
        return answer(200, { messaging_product: "whatsapp", contacts: [body.to ? { input: body.to, wa_id: body.to } : { input: body.recipient }], messages: [{ id: `wamid.${randomUUID().replace(/-/g, "")}` }] });
      }
      return err(400, 100, "Unsupported request");
    }
    return answer(404, {});
  };
}

/**
 * CHANNELS_MODE=fake: Meta's Resumable Upload API (PLAN.md review log #58) as its guide shows. Starting a session needs
 * a token the stand-in issued and one of the accepted types; the bytes must come with `OAuth <token>` and offset 0, and
 * a PDF must start as one. The call is kept (GET /dev/channels) with the file's size and type, not its bytes.
 */
export function fakeMediaUpload(redis: Redis): MediaFetch {
  const keep = async (c: Omit<FakeCall, "at">) => {
    await redis.multi().lpush(FAKE_BOX, JSON.stringify({ ...c, at: new Date().toISOString() })).ltrim(FAKE_BOX, 0, 499).exec();
  };
  const answer = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const err = (status: number, code: number, message: string) => answer(status, { error: { message, type: "OAuthException", code, fbtrace_id: "fake" } });
  return async (url, init) => {
    const u = new URL(url);
    if (u.hostname !== "graph.facebook.com" || init?.method !== "POST") return answer(404, {});
    const parts = u.pathname.split("/").slice(2);
    const sessions = `${FAKE_WA}uploads`;
    if (parts[1] === "uploads") {
      const token = u.searchParams.get("access_token") ?? "";
      if (!(await redis.get(`${FAKE_WA}token:${token}`))) return err(401, 190, "Invalid OAuth access token - Cannot parse access token");
      const type = u.searchParams.get("file_type") ?? "";
      const length = Number(u.searchParams.get("file_length"));
      if (!WA_UPLOAD_TYPES.includes(type as never) || !(length > 0) || !u.searchParams.get("file_name")) return err(400, 100, "Invalid parameter");
      const id = `upload:${randomUUID().replace(/-/g, "")}`;
      await redis.hset(sessions, id, JSON.stringify({ token, type, length, name: u.searchParams.get("file_name"), app: parts[0] }));
      return answer(200, { id });
    }
    const raw = parts[0]?.startsWith("upload:") ? await redis.hget(sessions, parts[0]) : null;
    if (!raw) return err(400, 100, "Unsupported post request");
    const s = JSON.parse(raw) as { token: string; type: string; length: number; name: string; app: string };
    if (init.headers?.authorization !== `OAuth ${s.token}`) return err(401, 190, "Invalid OAuth access token - Cannot parse access token");
    const bytes = init.body instanceof Uint8Array ? init.body : new TextEncoder().encode(init.body ?? "");
    if (init.headers?.file_offset !== "0" || bytes.length !== s.length) return err(400, 100, "Invalid parameter");
    if (s.type === "application/pdf" && Buffer.from(bytes.subarray(0, 5)).toString("latin1") !== "%PDF-") return err(400, 100, "Invalid file");
    await redis.hdel(sessions, parts[0]!);
    await keep({ provider: "whatsapp", method: "upload", account: s.app, body: { file_name: s.name, file_type: s.type, file_length: s.length } });
    return answer(200, { h: `4::${Buffer.from(`${s.type}:${randomUUID()}`).toString("base64url")}` });
  };
}


/** The stand-in's media a client "sent" (POST /dev/whatsapp/media): id → { phoneNumberId, mimeType, base64 }. */
export const FAKE_WA_MEDIA = "dev:wa:media:";
/** Phase 18E: the stand-in's Twilio media, by URL → { mimeType, base64 } (tests put them there). */
export const FAKE_TWILIO_MEDIA = "dev:twilio:media:";
const FAKE_MEDIA_HOST = "media.fake-meta.test";

/**
 * CHANNELS_MODE=fake: Meta's media download (PLAN.md review log #63) as its reference describes it. GET /{media-id}
 * with a token the stand-in issued (and, when given, the number the media came to) answers { url, mime_type, sha256,
 * file_size, id }; the URL gives the bytes only with the same Bearer token and for 5 minutes, else 404.
 */
export function fakeMediaDownload(redis: Redis): BytesFetch {
  const bytesOf = (status: number, body: Uint8Array | unknown) => ({
    ok: status < 400,
    status,
    text: async () => (body instanceof Uint8Array ? Buffer.from(body).toString("latin1") : JSON.stringify(body)),
    arrayBuffer: async () => (body instanceof Uint8Array ? body.slice().buffer : new ArrayBuffer(0)),
  });
  const err = (status: number, code: number, message: string) => bytesOf(status, { error: { message, type: "OAuthException", code, fbtrace_id: "fake" } });
  return async (url, init) => {
    const u = new URL(url);
    // Phase 18E: a file a client sent through Twilio (FAKE_TWILIO_MEDIA + its URL), only with that account's keys.
    if (u.hostname === "api.twilio.com") {
      const [sid = "", token = ""] = Buffer.from((init.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString().split(":");
      const raw = await redis.get(FAKE_TWILIO_MEDIA + url);
      if (!token || /^0+$/.test(token) || u.pathname.split("/")[3] !== sid) return bytesOf(401, { code: 20003, message: "Authenticate", status: 401 });
      if (!raw) return bytesOf(404, { code: 20404, message: "Not found", status: 404 });
      const m = JSON.parse(raw) as { mimeType: string; base64: string };
      const bytes = new Uint8Array(Buffer.from(m.base64, "base64"));
      return { ...bytesOf(200, bytes), headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? m.mimeType : n.toLowerCase() === "content-length" ? String(bytes.length) : null) } };
    }
    const token = init.headers.authorization?.replace(/^Bearer /, "") ?? "";
    if (!(await redis.get(`${FAKE_WA}token:${token}`))) return err(401, 190, "Invalid OAuth access token - Cannot parse access token");
    if (u.hostname === FAKE_MEDIA_HOST) {
      const id = u.searchParams.get("mid") ?? "";
      const issued = Number(u.searchParams.get("ts"));
      const raw = await redis.get(FAKE_WA_MEDIA + id);
      if (!raw || !(Date.now() - issued < 5 * 60_000)) return bytesOf(404, {});
      return bytesOf(200, new Uint8Array(Buffer.from((JSON.parse(raw) as { base64: string }).base64, "base64")));
    }
    if (u.hostname !== "graph.facebook.com") return bytesOf(404, {});
    const id = u.pathname.split("/").slice(2)[0] ?? "";
    const raw = await redis.get(FAKE_WA_MEDIA + id);
    if (!raw) return err(400, 100, "Invalid parameter");
    const m = JSON.parse(raw) as { phoneNumberId: string; mimeType: string; base64: string };
    const only = u.searchParams.get("phone_number_id");
    if (only && only !== m.phoneNumberId) return err(400, 100, "Invalid parameter");
    const bytes = Buffer.from(m.base64, "base64");
    return bytesOf(200, { messaging_product: "whatsapp", url: `https://${FAKE_MEDIA_HOST}/?mid=${encodeURIComponent(id)}&ts=${Date.now()}`, mime_type: m.mimeType, sha256: createHash("sha256").update(bytes).digest("hex"), file_size: String(bytes.length), id });
  };
}
