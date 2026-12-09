// WhatsApp through the salon's own Twilio account (Phase 18E). Twilio's Programmable Messaging REST API, with the
// same basic auth as texts (twilio.ts): the account check, a Messaging Service check, sending (free text or an approved
// Content template) and downloading a file a client sent. Names and shapes as Twilio's references give them (read
// 2026-12-09, each cited below).
import { call, ChannelError, type Fetch, retryableStatus, type SendResult, UNREACHABLE } from "./errors";
import type { TwilioAccount } from "./twilio";

const basic = (acct: Pick<TwilioAccount, "accountSid" | "authToken">) => `Basic ${Buffer.from(`${acct.accountSid}:${acct.authToken}`).toString("base64")}`;

/** Twilio's error answer as a ChannelError (the agent repo's readTwilioError, as twilio.ts). */
function twilioFailure(status: number, json: unknown) {
  const p = (json ?? {}) as { message?: string; code?: number | string };
  const msgText = p.message ? (p.code ? `${p.message} (Twilio ${p.code})` : p.message) : `Twilio answered ${status}`;
  return new ChannelError(msgText, retryableStatus(status), p.code !== undefined ? String(p.code) : undefined);
}

/**
 * The account the keys open: GET /2010-04-01/Accounts/{Sid}.json (Account resource, "Fetch an Account resource",
 * twilio.com/docs/iam/api/account: sid, friendly_name, status active | suspended | closed). Wrong keys: Twilio answers
 * 401, a ChannelError that isn't retryable.
 */
export async function twilioFetchAccount(fetchImpl: Fetch, acct: Pick<TwilioAccount, "accountSid" | "authToken">, base = "https://api.twilio.com"): Promise<{ sid: string; friendlyName: string | null; status: string }> {
  const { status, json } = await call(fetchImpl, "Twilio", `${base}/2010-04-01/Accounts/${encodeURIComponent(acct.accountSid)}.json`, { method: "GET", headers: { authorization: basic(acct) } });
  const p = (json ?? {}) as { sid?: string; friendly_name?: string | null; status?: string };
  if (status >= 400 || !p.sid || !p.status) throw twilioFailure(status, json);
  return { sid: p.sid, friendlyName: p.friendly_name ?? null, status: p.status };
}

/**
 * A Messaging Service of the account: GET https://messaging.twilio.com/v1/Services/{Sid} (Service resource, "Fetch a
 * Service resource", twilio.com/docs/messaging/api/service-resource: sid, friendly_name, account_sid). 404: no such
 * service on this account.
 */
export async function twilioFetchMessagingService(fetchImpl: Fetch, acct: Pick<TwilioAccount, "accountSid" | "authToken">, serviceSid: string, base = "https://messaging.twilio.com"): Promise<{ sid: string; friendlyName: string | null }> {
  const { status, json } = await call(fetchImpl, "Twilio", `${base}/v1/Services/${encodeURIComponent(serviceSid)}`, { method: "GET", headers: { authorization: basic(acct) } });
  const p = (json ?? {}) as { sid?: string; friendly_name?: string | null };
  if (status >= 400 || !p.sid) throw twilioFailure(status, json);
  return { sid: p.sid, friendlyName: p.friendly_name ?? null };
}

/** A WhatsApp address as Twilio writes it: "whatsapp:" and the E.164 number. */
export const twilioWhatsAppAddress = (e164: string) => (e164.startsWith("whatsapp:") ? e164 : `whatsapp:${e164}`);

/**
 * A WhatsApp message through the salon's Twilio account: POST /2010-04-01/Accounts/{sid}/Messages.json with To and
 * From as `whatsapp:<E.164>` (a Messaging Service SID goes in MessagingServiceSid), and either Body (free text: only
 * inside the 24 hours after the client last wrote) or ContentSid with ContentVariables, a JSON string of placeholder →
 * value ({"1": "Ana"}), for an approved Content template ("Send templates created with the Content Template Builder",
 * twilio.com/docs/content/send-templates-created-with-the-content-template-builder).
 */
export async function twilioSendWhatsApp(
  fetchImpl: Fetch,
  acct: TwilioAccount,
  msg: { to: string; body?: string; contentSid?: string; contentVariables?: Record<string, string>; statusCallback?: string },
  base = "https://api.twilio.com",
): Promise<SendResult> {
  const form = new URLSearchParams();
  form.set("To", twilioWhatsAppAddress(msg.to));
  if (acct.from.startsWith("MG")) form.set("MessagingServiceSid", acct.from);
  else form.set("From", twilioWhatsAppAddress(acct.from));
  if (msg.contentSid) {
    form.set("ContentSid", msg.contentSid);
    if (msg.contentVariables && Object.keys(msg.contentVariables).length) form.set("ContentVariables", JSON.stringify(msg.contentVariables));
  } else form.set("Body", msg.body ?? "");
  if (msg.statusCallback) form.set("StatusCallback", msg.statusCallback);
  const { status, json } = await call(fetchImpl, "Twilio", `${base}/2010-04-01/Accounts/${encodeURIComponent(acct.accountSid)}/Messages.json`, {
    method: "POST",
    headers: { authorization: basic(acct), "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const p = (json ?? {}) as { sid?: string };
  if (status >= 400 || !p.sid) throw twilioFailure(status, json);
  return { providerId: p.sid, status: "queued" };
}

/** A media file of one of the account's messages: https://api.twilio.com/2010-04-01/Accounts/{AC}/Messages/{MM}/Media/{ME}. */
export const TWILIO_MEDIA_URL = /^https:\/\/api\.twilio\.com\/2010-04-01\/Accounts\/(AC[0-9a-fA-F]{32})\/Messages\/(?:MM|SM)[0-9a-fA-F]{32}\/Media\/ME[0-9a-fA-F]{32}$/;

/** True when the URL is a media file of this account's own messages: nothing else is ever fetched with its keys. */
export function isTwilioMediaUrl(url: string, accountSid?: string): boolean {
  const m = TWILIO_MEDIA_URL.exec(url);
  return Boolean(m && (accountSid === undefined || m[1] === accountSid));
}

/** A fetch that reads bytes; the global fetch is one. */
export type TwilioBytesFetch = (
  url: string,
  init: { method: "GET"; headers: Record<string, string> },
) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string>; headers?: { get(name: string): string | null } }>;

/** WhatsApp's largest media file (16 MB). */
export const TWILIO_WA_MEDIA_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Downloads a file a client sent (the incoming message's MediaUrl0) with the account's keys: HTTP basic auth, which
 * Twilio requires when the account enforces it on media. Only a media URL of this account is fetched (no SSRF through a
 * forged URL), and at most `maxBytes`.
 */
export async function twilioDownloadMedia(
  fetchImpl: TwilioBytesFetch,
  acct: Pick<TwilioAccount, "accountSid" | "authToken">,
  url: string,
  maxBytes = TWILIO_WA_MEDIA_MAX_BYTES,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  if (!isTwilioMediaUrl(url, acct.accountSid)) throw new ChannelError("Not a media file of this Twilio account", false);
  let res: Awaited<ReturnType<TwilioBytesFetch>>;
  try {
    res = await fetchImpl(url, { method: "GET", headers: { authorization: basic(acct) } });
  } catch (err) {
    throw new ChannelError(`Twilio could not be reached: ${(err as Error).message}`, true, UNREACHABLE);
  }
  if (!res.ok) throw new ChannelError(`Twilio answered ${res.status}`, retryableStatus(res.status));
  const tooBig = () => new ChannelError(`The file is larger than ${Math.round(maxBytes / 1048576)} MB (WhatsApp)`, false);
  const declared = Number(res.headers?.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) throw tooBig();
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > maxBytes) throw tooBig();
  return { bytes, mimeType: (res.headers?.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim() };
}

/** What Twilio posts for the salon's WhatsApp sender: a client's message, a status of one we sent, or nothing we use. */
export type TwilioWaEvent =
  | {
      kind: "message";
      sid: string;
      /** The client's number, E.164. */
      from: string;
      name: string | null;
      text: string | null;
      buttonPayload: string | null;
      /** The first file, when there is one. */
      media: { url: string; contentType: string | null } | null;
      location: { latitude: string; longitude: string } | null;
      repliedTo: string | null;
    }
  | { kind: "status"; sid: string; status: string; errorCode: string | null };

const s = (v: string | string[] | undefined): string | null => (typeof v === "string" && v ? v : Array.isArray(v) && typeof v[0] === "string" && v[0] ? v[0] : null);

/**
 * Reads Twilio's form fields ("Incoming message webhook" request parameters, twilio.com/docs/messaging/guides/webhook-
 * request; status callbacks: MessageSid, MessageStatus, ErrorCode, twilio.com/docs/messaging/guides/track-outbound-
 * message-status). A status callback carries MessageStatus (incoming messages only "receiving"/"received"); a message
 * comes From `whatsapp:+…` with Body, ProfileName, ButtonPayload, NumMedia / MediaUrl0 / MediaContentType0, Latitude /
 * Longitude, OriginalRepliedMessageSid. Anything else (a text to the number, unknown shapes) is null.
 */
export function parseTwilioWhatsApp(params: Record<string, string | string[] | undefined>): TwilioWaEvent | null {
  const sid = s(params.MessageSid) ?? s(params.SmsSid);
  if (!sid || !/^(SM|MM)[0-9a-fA-F]{32}$/.test(sid)) return null;
  const status = s(params.MessageStatus);
  if (status && status !== "received" && status !== "receiving") return { kind: "status", sid, status, errorCode: s(params.ErrorCode) };
  const from = s(params.From);
  if (!from?.startsWith("whatsapp:")) return null;
  const e164 = from.slice(9);
  if (!/^\+[1-9]\d{6,14}$/.test(e164)) return null;
  const n = Number(s(params.NumMedia) ?? "0");
  const url = n > 0 ? s(params.MediaUrl0) : null;
  const lat = s(params.Latitude);
  const lon = s(params.Longitude);
  return {
    kind: "message",
    sid,
    from: e164,
    name: s(params.ProfileName),
    text: s(params.Body) ?? s(params.ButtonText),
    buttonPayload: s(params.ButtonPayload),
    media: url ? { url, contentType: s(params.MediaContentType0) } : null,
    location: lat && lon ? { latitude: lat, longitude: lon } : null,
    repliedTo: s(params.OriginalRepliedMessageSid),
  };
}
