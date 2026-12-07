// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
//
// Telegram Bot API (PLAN.md source map: Pronto `lib/telegram.ts` → packages/channels). From Pronto: sendMessage with HTML
// and no link previews, setWebhook with a secret_token, getMe to check a token, and the webhook secret derived per
// salon by HMAC from a server key (Telegram sends it back in X-Telegram-Bot-Api-Secret-Token, so a webhook URL alone
// can't be used to post fake updates). Ours: failures are thrown as ChannelError (retryable or not) instead of
// returning false, Telegram's own retry_after/blocked answers are told apart, and text is escaped for HTML.
import { createHmac, timingSafeEqual } from "node:crypto";
import { call, ChannelError, type Fetch, retryableStatus, type SendResult } from "./errors";

const BASE = "https://api.telegram.org/bot";

/** The secret_token for a salon's webhook: hex, inside Telegram's allowed A-Z a-z 0-9 _ - alphabet. */
export function telegramWebhookSecret(serverKey: string, tenantId: string): string {
  if (!serverKey) throw new Error("The Telegram webhook key is not set");
  return createHmac("sha256", serverKey).update(tenantId).digest("hex");
}

/** Checks the X-Telegram-Bot-Api-Secret-Token header of an incoming update. */
export function verifyTelegramWebhook(serverKey: string, tenantId: string, header: string | null | undefined): boolean {
  if (!header || !serverKey) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(telegramWebhookSecret(serverKey, tenantId));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Text for parse_mode HTML: only &, < and > must be escaped. */
export const telegramEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

type TgAnswer<T> = { ok: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } };

async function tg<T>(fetchImpl: Fetch, token: string, method: string, body?: unknown, base = BASE): Promise<T> {
  const { status, json } = await call(fetchImpl, "Telegram", `${base}${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const a = (json ?? {}) as TgAnswer<T>;
  if (!a.ok || a.result === undefined) {
    const code = a.error_code ?? status;
    // 429 (too many requests) and 5xx can be tried again; 400 (chat not found), 401 (bad token), 403 (blocked by the user) can't.
    throw new ChannelError(a.description ?? `Telegram answered ${status}`, retryableStatus(code), String(code));
  }
  return a.result;
}

/** sendMessage: HTML, no link previews (Pronto's). */
export async function telegramSend(fetchImpl: Fetch, token: string, chatId: string, html: string, base?: string): Promise<SendResult> {
  const r = await tg<{ message_id: number }>(fetchImpl, token, "sendMessage", { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true }, base);
  return { providerId: String(r.message_id), status: "sent" };
}

/** setWebhook with the salon's secret_token. */
export async function telegramSetWebhook(fetchImpl: Fetch, token: string, url: string, secretToken: string, base?: string): Promise<void> {
  await tg<boolean>(fetchImpl, token, "setWebhook", { url, secret_token: secretToken }, base);
}

/** getMe: whether a bot token works, and the bot's @username. */
export async function telegramBotInfo(fetchImpl: Fetch, token: string, base?: string): Promise<{ username: string; name: string }> {
  const r = await tg<{ username: string; first_name: string }>(fetchImpl, token, "getMe", undefined, base);
  return { username: r.username, name: r.first_name };
}

/** The parts of an incoming update we use: a text message from a private chat. */
export interface TelegramIncoming {
  updateId: number;
  chatId: string;
  messageId: string;
  text: string;
  from: { id: string; name: string; username: string | null };
}
export function parseTelegramUpdate(u: unknown): TelegramIncoming | null {
  const up = u as { update_id?: number; message?: { message_id?: number; text?: string; chat?: { id?: number | string; type?: string }; from?: { id?: number; first_name?: string; last_name?: string; username?: string } } };
  const m = up?.message;
  if (typeof up?.update_id !== "number" || !m || typeof m.text !== "string" || m.chat?.id === undefined || m.chat.type !== "private") return null;
  return {
    updateId: up.update_id,
    chatId: String(m.chat.id),
    messageId: String(m.message_id ?? ""),
    text: m.text,
    from: {
      id: String(m.from?.id ?? m.chat.id),
      name: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(" ") || m.from?.username || "Telegram user",
      username: m.from?.username ?? null,
    },
  };
}
