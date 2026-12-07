import { randomUUID } from "node:crypto";
import type { Fetch } from "@salon/channels";
import type { Redis } from "ioredis";

export const FAKE_BOX = "dev:channels";

/** What the stand-in kept: one call that would have gone to a provider. */
export interface FakeCall {
  provider: "telegram" | "viber" | "twilio" | "msg91";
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
      const body = Object.fromEntries(new URLSearchParams(init?.body ?? ""));
      await keep({ provider: "twilio", method: "Messages", account: sid, body });
      return answer(201, { sid: `SM${randomUUID().replace(/-/g, "")}`, status: "queued" });
    }
    if (u.hostname === "control.msg91.com" && u.pathname === "/api/v5/flow") {
      const body = json();
      // MSG91's reference shows only its success answer; a refusal here is our stand-in's, with its error 207's words.
      if (/^0+$/.test(init?.headers?.authkey ?? "")) return answer(401, { type: "error", message: "Invalid authentication key" });
      await keep({ provider: "msg91", method: "flow", account: String(body.template_id ?? ""), body });
      return answer(200, { type: "success", message: randomUUID().replace(/-/g, "").slice(0, 24) });
    }
    return answer(404, {});
  };
}
