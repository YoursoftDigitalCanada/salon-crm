// WhatsApp Cloud API, from Meta's own reference, read 2026-12-08 (PLAN.md review log #53): neither Pronto nor the
// agent repo has a Cloud API client (Pronto only opens wa.me links). "Send Message" is
// POST https://graph.facebook.com/{Version}/{Phone-Number-ID}/messages with `Authorization: Bearer <token>` and a JSON
// body { messaging_product: "whatsapp", recipient_type: "individual", to, type, ... }; success is
// { messaging_product, contacts: [{ input, wa_id }], messages: [{ id: "wamid…" }] }. A failure is
// { error: { message, type, code, error_data: { details }, fbtrace_id } }, handled by `code` as Meta advises
// (developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-phone-number/message-api,
// …/whatsapp/support/error-codes).
import { call, ChannelError, type Fetch, retryableStatus, type SendResult } from "@salon/channels";

/** The Graph API version the reference was read at. */
export const GRAPH_VERSION = "v25.0";
export const GRAPH_BASE = "https://graph.facebook.com";

export interface WhatsAppAccount {
  /** The business phone number's id (WhatsApp Manager → phone numbers), not the number itself. */
  phoneNumberId: string;
  /** A system user or Embedded Signup business token with whatsapp_business_messaging. */
  accessToken: string;
}

/**
 * Error codes Meta says to try again later for: throttling (4 app rate limit, 80007 account rate limit, 130429
 * throughput, 131056 too many to one recipient), 131000 unknown ("Try again") and 131016 service unavailable.
 * Everything else (bad token, not a WhatsApp number, outside the 24 h window, opted out of marketing…) won't get
 * better by itself.
 */
export const WHATSAPP_RETRYABLE_CODES = new Set([4, 80007, 130429, 131000, 131016, 131056]);

/** Our E.164 ("+16505551234") to the Cloud API's `to` (country code and number, digits). */
export const waRecipient = (e164: string) => e164.replace(/^\+/, "");
/**
 * Who a message goes to: a phone number in `to`, or, for a client known only by Meta's business-scoped user id (a user
 * with a username may hide their number), that id in `recipient` (Meta's "Business-scoped user IDs" page, read
 * 2026-12-08: BSUIDs go in their own field; when both are given the phone number wins).
 */
export const waAddress = (address: string): { to: string } | { recipient: string } => (/^\+?\d{6,15}$/.test(address) ? { to: waRecipient(address) } : { recipient: address });

/** A template's language as the Cloud API wants it ("en_US"), from ours ("en-US", "fr-CA", "hi"). */
export const waLanguage = (locale: string) => locale.replace("-", "_");

export type TemplateParameter = { type: "text"; text: string } | { type: "payload"; payload: string };

export interface TemplateComponent {
  type: "header" | "body" | "button";
  sub_type?: "quick_reply" | "url";
  index?: string;
  parameters: Array<TemplateParameter | { type: "document"; document: { link: string; filename?: string } }>;
}

export interface ReplyButton {
  /** Comes back in the webhook when tapped; at most 256 characters. */
  id: string;
  /** At most 20 characters, unique in the message. */
  title: string;
}

/** Meta's error answer ({ error: { message, code, error_data: { details } } }) as a ChannelError, retryable by its code. */
export function graphError(status: number, json: unknown): ChannelError {
  const e = ((json ?? {}) as { error?: { message?: unknown; code?: unknown; error_data?: { details?: unknown } } }).error ?? {};
  const code = typeof e.code === "number" ? e.code : undefined;
  const details = typeof e.error_data?.details === "string" ? e.error_data.details : undefined;
  const msg = typeof e.message === "string" && e.message ? e.message : `WhatsApp answered ${status}`;
  const retryable = code !== undefined ? WHATSAPP_RETRYABLE_CODES.has(code) : retryableStatus(status);
  return new ChannelError(details ? `${msg}: ${details} (WhatsApp)` : `${msg} (WhatsApp)`, retryable, code !== undefined ? String(code) : undefined);
}

/** One Graph API call with a token; returns the JSON of a 2xx answer, throws graphError otherwise. */
export async function graph(fetchImpl: Fetch, token: string, method: "GET" | "POST" | "DELETE", path: string, body?: unknown, base = GRAPH_BASE): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const { status, json } = await call(fetchImpl, "WhatsApp", `${base}/${GRAPH_VERSION}/${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  if (status >= 400 || !json || typeof json !== "object") throw graphError(status, json);
  return json as Record<string, unknown>;
}

async function send(fetchImpl: Fetch, acct: WhatsAppAccount, to: string, message: Record<string, unknown>, base: string): Promise<SendResult> {
  const { status, json } = await call(fetchImpl, "WhatsApp", `${base}/${GRAPH_VERSION}/${encodeURIComponent(acct.phoneNumberId)}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${acct.accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", ...waAddress(to), ...message }),
  });
  const id = ((json ?? {}) as { messages?: Array<{ id?: unknown }> }).messages?.[0]?.id;
  if (status < 400 && typeof id === "string" && id) return { providerId: id, status: "queued" };
  throw graphError(status, json);
}

/** A free-form text: only inside the 24 h after the client last wrote (otherwise Meta refuses it, code 131047). */
export function waSendText(fetchImpl: Fetch, acct: WhatsAppAccount, msg: { to: string; body: string; previewUrl?: boolean }, base = GRAPH_BASE) {
  return send(fetchImpl, acct, msg.to, { type: "text", text: { body: msg.body, preview_url: msg.previewUrl ?? false } }, base);
}

/** An approved template, by name and language, with its variable parts. Works outside the 24 h window. */
export function waSendTemplate(
  fetchImpl: Fetch,
  acct: WhatsAppAccount,
  msg: { to: string; name: string; locale: string; components?: TemplateComponent[] },
  base = GRAPH_BASE,
) {
  const template: Record<string, unknown> = { name: msg.name, language: { code: waLanguage(msg.locale), policy: "deterministic" } };
  if (msg.components?.length) template.components = msg.components;
  return send(fetchImpl, acct, msg.to, { type: "template", template }, base);
}

/** An interactive message with one to three reply buttons (inside the 24 h window). */
export function waSendButtons(fetchImpl: Fetch, acct: WhatsAppAccount, msg: { to: string; body: string; buttons: ReplyButton[]; footer?: string }, base = GRAPH_BASE) {
  if (msg.buttons.length < 1 || msg.buttons.length > 3) throw new Error("WhatsApp reply buttons: one to three");
  for (const b of msg.buttons) {
    if (!b.title || b.title.length > 20) throw new Error(`WhatsApp button title must be 1-20 characters: "${b.title}"`);
    if (!b.id || b.id.length > 256 || b.id.trim() !== b.id) throw new Error(`WhatsApp button id must be 1-256 characters, no outer spaces`);
  }
  if (new Set(msg.buttons.map((b) => b.title)).size !== msg.buttons.length) throw new Error("WhatsApp button titles must be unique");
  const interactive: Record<string, unknown> = {
    type: "button",
    body: { text: msg.body },
    action: { buttons: msg.buttons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title } })) },
  };
  if (msg.footer) interactive.footer = { text: msg.footer };
  return send(fetchImpl, acct, msg.to, { type: "interactive", interactive }, base);
}

/** A list message (Meta's "Interactive list messages" page): up to 10 rows in all, inside the 24 h window. */
export interface ListRow {
  id: string;
  title: string;
  description?: string;
}
export function waListMessage(msg: { body: string; button: string; sections: Array<{ title: string; rows: ListRow[] }>; header?: string; footer?: string }) {
  const rows = msg.sections.flatMap((s) => s.rows);
  if (!rows.length || rows.length > 10) throw new Error("WhatsApp list: one to ten rows in all");
  if (msg.sections.length > 10) throw new Error("WhatsApp list: at most ten sections");
  if (!msg.button || msg.button.length > 20) throw new Error(`WhatsApp list button must be 1-20 characters: "${msg.button}"`);
  for (const s of msg.sections) if (!s.title || s.title.length > 24) throw new Error(`WhatsApp list section title must be 1-24 characters: "${s.title}"`);
  for (const r of rows) {
    if (!r.title || r.title.length > 24) throw new Error(`WhatsApp list row title must be 1-24 characters: "${r.title}"`);
    if (!r.id || r.id.length > 200) throw new Error("WhatsApp list row id must be 1-200 characters");
    if (r.description && r.description.length > 72) throw new Error(`WhatsApp list row description: at most 72 characters`);
  }
  if (msg.header && msg.header.length > 60) throw new Error("WhatsApp list header: at most 60 characters");
  if (msg.footer && msg.footer.length > 60) throw new Error("WhatsApp list footer: at most 60 characters");
  return {
    type: "list",
    ...(msg.header ? { header: { type: "text", text: msg.header } } : {}),
    body: { text: msg.body },
    ...(msg.footer ? { footer: { text: msg.footer } } : {}),
    action: { button: msg.button, sections: msg.sections.map((s) => ({ title: s.title, rows: s.rows.map((r) => ({ id: r.id, title: r.title, ...(r.description ? { description: r.description } : {}) })) })) },
  };
}

/**
 * A Flow message (Meta's "Send a Flow message", user-initiated conversations): a published Flow by id, opened with a
 * call to action; `flow_action` data_exchange makes the Flow ask our endpoint for its first screen.
 */
export function waFlowMessage(msg: { body: string; cta: string; flowId: string; flowToken: string; mode?: "draft" | "published"; header?: string; footer?: string }) {
  return {
    type: "flow",
    ...(msg.header ? { header: { type: "text", text: msg.header } } : {}),
    body: { text: msg.body },
    ...(msg.footer ? { footer: { text: msg.footer } } : {}),
    action: {
      name: "flow",
      parameters: {
        flow_message_version: "3",
        flow_id: msg.flowId,
        flow_token: msg.flowToken,
        flow_cta: msg.cta,
        flow_action: "data_exchange",
        ...(msg.mode === "draft" ? { mode: "draft" } : {}),
      },
    },
  };
}

/** Sends an interactive message (a list, a Flow, reply buttons) built above. */
export function waSendInteractive(fetchImpl: Fetch, acct: WhatsAppAccount, msg: { to: string; interactive: Record<string, unknown> }, base = GRAPH_BASE) {
  return send(fetchImpl, acct, msg.to, { type: "interactive", interactive: msg.interactive }, base);
}
