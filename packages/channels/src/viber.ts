// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
//
// Viber Bot API (PLAN.md source map: Pronto `lib/viber.ts` → packages/channels). From Pronto: send_message with the
// X-Viber-Auth-Token header, set_webhook for conversation_started / message / subscribed, get_account_info to check a
// token, status 0 meaning success, and the X-Viber-Content-Signature check (HMAC-SHA256 of the raw body, keyed by the
// bot token) before the body is read. Ours: the sender name is the salon's (Pronto sent its own name), failures are
// ChannelError.
import { createHmac, timingSafeEqual } from "node:crypto";
import { call, ChannelError, type Fetch, type SendResult } from "./errors";

const BASE = "https://chatapi.viber.com/pa";

/** Checks X-Viber-Content-Signature against the exact bytes Viber signed. */
export function verifyViberSignature(botToken: string, rawBody: string | Buffer, header: string | null | undefined): boolean {
  if (!header || !botToken) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(createHmac("sha256", botToken).update(rawBody).digest("hex"));
  return a.length === b.length && timingSafeEqual(a, b);
}

type ViberAnswer = { status?: number; status_message?: string; message_token?: number | string; name?: string; uri?: string };

/** Viber's "Too many requests" (its send_message docs); any other non-zero status won't get better by trying again. */
const TOO_MANY = 12;

async function viber(fetchImpl: Fetch, token: string, path: string, body: unknown, base = BASE): Promise<ViberAnswer> {
  const { status, json } = await call(fetchImpl, "Viber", `${base}/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-viber-auth-token": token },
    body: JSON.stringify(body),
  });
  const a = (json ?? {}) as ViberAnswer;
  if (status >= 500 || status === 429) throw new ChannelError(`Viber answered ${status}`, true);
  if (a.status !== 0) {
    const code = a.status ?? status;
    throw new ChannelError(a.status_message ?? `Viber answered ${status}`, code === TOO_MANY, String(code));
  }
  return a;
}

export async function viberSend(fetchImpl: Fetch, token: string, receiver: string, text: string, senderName: string, base?: string): Promise<SendResult> {
  // Viber allows a sender name of up to 28 characters.
  const a = await viber(fetchImpl, token, "send_message", { receiver, min_api_version: 1, sender: { name: senderName.slice(0, 28) }, type: "text", text }, base);
  return { providerId: String(a.message_token ?? ""), status: "sent" };
}

export async function viberSetWebhook(fetchImpl: Fetch, token: string, url: string, base?: string): Promise<void> {
  await viber(fetchImpl, token, "set_webhook", { url, event_types: ["conversation_started", "message", "subscribed"], send_name: true }, base);
}

export async function viberBotInfo(fetchImpl: Fetch, token: string, base?: string): Promise<{ name: string; uri: string }> {
  const a = await viber(fetchImpl, token, "get_account_info", {}, base);
  return { name: a.name ?? "", uri: a.uri ?? "" };
}

/** The parts of a callback we use: a text message from a user. */
export interface ViberIncoming {
  token: string;
  userId: string;
  name: string;
  text: string;
}
export function parseViberCallback(u: unknown): ViberIncoming | null {
  const c = u as { event?: string; message_token?: number | string; sender?: { id?: string; name?: string }; message?: { type?: string; text?: string } };
  if (c?.event !== "message" || !c.sender?.id || c.message?.type !== "text" || typeof c.message.text !== "string") return null;
  return { token: String(c.message_token ?? ""), userId: c.sender.id, name: c.sender.name || "Viber user", text: c.message.text };
}
