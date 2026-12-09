// Ported from the AI agent platform (apps/api/src/modules/twilio/twilio.service.ts sendSms / request / readTwilioError,
// and twilio/twilio-signature.service.ts): Programmable Messaging over its REST API with basic auth, and the
// X-Twilio-Signature check of status callbacks and incoming texts (HMAC-SHA1 of the URL plus the sorted form fields).
import { createHmac, timingSafeEqual } from "node:crypto";
import { call, ChannelError, type Fetch, retryableStatus, type SendResult, UNREACHABLE } from "./errors";

export interface TwilioAccount {
  accountSid: string;
  authToken: string;
  /** The sending number (E.164) or a Messaging Service SID (MG…). */
  from: string;
}

/** POST /2010-04-01/Accounts/{sid}/Messages.json. `statusCallback` gets delivered / failed updates. */
export async function twilioSendSms(
  fetchImpl: Fetch,
  acct: TwilioAccount,
  msg: { to: string; body: string; statusCallback?: string },
  base = "https://api.twilio.com",
): Promise<SendResult> {
  const form = new URLSearchParams();
  form.set("To", msg.to);
  form.set(acct.from.startsWith("MG") ? "MessagingServiceSid" : "From", acct.from);
  form.set("Body", msg.body);
  if (msg.statusCallback) form.set("StatusCallback", msg.statusCallback);
  const { status, json } = await call(fetchImpl, "Twilio", `${base}/2010-04-01/Accounts/${encodeURIComponent(acct.accountSid)}/Messages.json`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${acct.accountSid}:${acct.authToken}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });
  const p = (json ?? {}) as { sid?: string; status?: string; message?: string; code?: number | string };
  if (status >= 400 || !p.sid) {
    // The agent repo's readTwilioError: Twilio's message with its code.
    const msgText = p.message ? (p.code ? `${p.message} (Twilio ${p.code})` : p.message) : `Twilio answered ${status}`;
    throw new ChannelError(msgText, retryableStatus(status), p.code !== undefined ? String(p.code) : undefined);
  }
  return { providerId: p.sid, status: "queued" };
}

/**
 * Replaces what a live call is doing with new TwiML: POST /2010-04-01/Accounts/{sid}/Calls/{callSid}.json with Twiml
 * (the agent repo's endCallWithMessage, which sent <Say> and <Hangup/> this way). The voice service sends <Dial> to put
 * a caller through to the salon.
 */
export async function twilioUpdateCall(fetchImpl: Fetch, acct: Pick<TwilioAccount, "accountSid" | "authToken">, callSid: string, twiml: string, base = "https://api.twilio.com", timeoutMs = 10_000): Promise<void> {
  const form = new URLSearchParams();
  form.set("Twiml", twiml);
  const { status, json } = await call(fetchImpl, "Twilio", `${base}/2010-04-01/Accounts/${encodeURIComponent(acct.accountSid)}/Calls/${encodeURIComponent(callSid)}.json`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${acct.accountSid}:${acct.authToken}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
    // A live call waits on this (the caller hears silence): give up after a while rather than hang.
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (status >= 400) {
    const p = (json ?? {}) as { message?: string; code?: number | string };
    const msgText = p.message ? (p.code ? `${p.message} (Twilio ${p.code})` : p.message) : `Twilio answered ${status}`;
    throw new ChannelError(msgText, retryableStatus(status), p.code !== undefined ? String(p.code) : undefined);
  }
}

/** Twilio's signature: base64 HMAC-SHA1, keyed by the auth token, of the full URL followed by each form field (sorted) and its value. */
export function twilioSignature(authToken: string, url: string, params: Record<string, string | string[] | undefined>): string {
  const payload = Object.keys(params)
    .sort()
    .reduce((acc, key) => {
      const v = params[key];
      if (v === undefined) return acc;
      return `${acc}${key}${Array.isArray(v) ? v.join("") : v}`;
    }, url);
  return createHmac("sha1", authToken).update(payload).digest("base64");
}

export function verifyTwilioSignature(authToken: string, url: string, params: Record<string, string | string[] | undefined>, signature: string | null | undefined): boolean {
  if (!signature || !authToken) return false;
  const a = Buffer.from(signature);
  const b = Buffer.from(twilioSignature(authToken, url, params));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A Twilio message status as ours (the agent repo's mapTwilioStatus): accepted, queued, sending and sent are sent. */
export function twilioStatus(s: string | undefined): "queued" | "sent" | "delivered" | "read" | "failed" {
  if (s === "delivered") return "delivered";
  if (s === "read") return "read";
  if (["failed", "undelivered", "canceled"].includes(s ?? "")) return "failed";
  if (["accepted", "queued", "sending", "sent"].includes(s ?? "")) return "sent";
  return "queued";
}

export interface TwilioOutboundCall {
  to: string;
  /** One of the account's Twilio numbers (E.164). */
  from: string;
  /** Where Twilio asks for the call's TwiML once it is answered. */
  url: string;
  statusCallback: string;
  /** Answering machine detection (Twilio: Enable or DetectMessageEnd); off when absent. */
  machineDetection?: "Enable" | "DetectMessageEnd";
  /** Seconds (Twilio: 3–59, default 30). */
  machineDetectionTimeout?: number;
}

/**
 * Places a call: POST /2010-04-01/Accounts/{sid}/Calls.json. Copied from ai-agent-platform (commit 00bfc6a)
 * apps/api/src/modules/twilio/twilio.service.ts startOutboundCall (To, From, Url, Method POST, StatusCallback,
 * StatusCallbackMethod POST, StatusCallbackEvent "initiated ringing answered completed", MachineDetection +
 * MachineDetectionTimeout) and readTwilioError. Changed: machine detection is the caller's choice rather than an env
 * flag, and a network failure or 5xx/429 is a retryable ChannelError. Parameter names and values as Twilio's Call
 * resource reference gives them (twilio.com/docs/voice/api/call-resource, read 2026-12-08).
 */
export async function twilioStartCall(fetchImpl: Fetch, acct: Pick<TwilioAccount, "accountSid" | "authToken">, c: TwilioOutboundCall, base = "https://api.twilio.com"): Promise<{ sid: string; status: string }> {
  const form = new URLSearchParams();
  form.set("To", c.to);
  form.set("From", c.from);
  form.set("Url", c.url);
  form.set("Method", "POST");
  form.set("StatusCallback", c.statusCallback);
  form.set("StatusCallbackMethod", "POST");
  form.set("StatusCallbackEvent", "initiated ringing answered completed");
  if (c.machineDetection) {
    form.set("MachineDetection", c.machineDetection);
    // Twilio's default, 30 s (review: the agent's 3 s cuts a voicemail greeting short).
    form.set("MachineDetectionTimeout", String(c.machineDetectionTimeout ?? 30));
  }
  const { status, json } = await call(fetchImpl, "Twilio", `${base}/2010-04-01/Accounts/${encodeURIComponent(acct.accountSid)}/Calls.json`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${acct.accountSid}:${acct.authToken}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const p = (json ?? {}) as { sid?: string; status?: string; message?: string; code?: number | string };
  if (status >= 400 || !p.sid) {
    const msgText = p.message ? (p.code ? `${p.message} (Twilio ${p.code})` : p.message) : `Twilio answered ${status}`;
    // 502 / 504: a gateway between us and Twilio failed or timed out, so the call may still have been placed: unknown.
    if (status === 502 || status === 504) throw new ChannelError(msgText, true, UNREACHABLE);
    throw new ChannelError(msgText, retryableStatus(status), p.code !== undefined ? String(p.code) : undefined);
  }
  return { sid: p.sid, status: p.status ?? "queued" };
}

/** ChannelError.code from twilioFetchCall when Twilio answered 404. */
export const CALL_NOT_FOUND = "not_found";

/** A call's state as Twilio's Call resource gives it (status: queued, ringing, in-progress, completed, busy, failed, no-answer, canceled). */
export interface TwilioCallState {
  sid: string;
  status: string;
  /** Seconds, once the call has ended. */
  duration: number | null;
  answeredBy: string | null;
}

/**
 * Fetches one call: GET /2010-04-01/Accounts/{AccountSid}/Calls/{Sid}.json (Twilio's Call resource reference, "Fetch
 * a Call resource", twilio.com/docs/voice/api/call-resource, read 2026-12-08; the status values are that page's).
 * Ours (the agent repo never reads a call back). voice.dial uses it for a call that has had no word from Twilio for an
 * hour. The page says the resource is eventually consistent, so a just-created call may not be there yet: a 404 is a
 * ChannelError that is not retryable, and the caller decides.
 */
export async function twilioFetchCall(fetchImpl: Fetch, acct: Pick<TwilioAccount, "accountSid" | "authToken">, callSid: string, base = "https://api.twilio.com"): Promise<TwilioCallState> {
  const { status, json } = await call(fetchImpl, "Twilio", `${base}/2010-04-01/Accounts/${encodeURIComponent(acct.accountSid)}/Calls/${encodeURIComponent(callSid)}.json`, {
    method: "GET",
    headers: { authorization: `Basic ${Buffer.from(`${acct.accountSid}:${acct.authToken}`).toString("base64")}` },
    signal: AbortSignal.timeout(15_000),
  });
  const p = (json ?? {}) as { sid?: string; status?: string; duration?: string | number | null; answered_by?: string | null; message?: string; code?: number | string };
  if (status >= 400 || !p.sid || !p.status) {
    const msgText = p.message ? (p.code ? `${p.message} (Twilio ${p.code})` : p.message) : `Twilio answered ${status}`;
    // HTTP 404: Twilio has no such call (or, being eventually consistent, not yet).
    throw new ChannelError(msgText, retryableStatus(status), status === 404 ? CALL_NOT_FOUND : p.code !== undefined ? String(p.code) : undefined);
  }
  const d = p.duration === null || p.duration === undefined || p.duration === "" ? null : Number(p.duration);
  return { sid: p.sid, status: p.status, duration: d !== null && Number.isFinite(d) ? d : null, answeredBy: p.answered_by ?? null };
}

/**
 * The calls Twilio has to `to` from `from` that started on or after `since`'s UTC date, newest first: GET
 * /2010-04-01/Accounts/{AccountSid}/Calls.json with To, From and StartTime>= ("Read multiple Call resources" /
 * "Retrieve a list of Calls", twilio.com/docs/voice/api/call-resource, read 2026-12-08: StartTime takes a date,
 * YYYY-MM-DD in UTC; the list is under "calls"; each call's start_time and date_created are RFC 2822). Ours: voice.dial's
 * sweep asks this before it tries again a call whose create got no answer, so a call Twilio did place isn't placed
 * twice. Calls created before `since` itself (the same day) are left out here.
 */
export async function twilioFindCalls(fetchImpl: Fetch, acct: Pick<TwilioAccount, "accountSid" | "authToken">, q: { to: string; from: string; since: Date }, base = "https://api.twilio.com"): Promise<TwilioCallState[]> {
  const params = new URLSearchParams({ To: q.to, From: q.from, "StartTime>": q.since.toISOString().slice(0, 10), PageSize: "20" });
  // The parameter's name is "StartTime>" ("on or after"); sent as StartTime%3E=<date>, which is the doc's StartTime>=<date>.
  const qs = params.toString();
  const { status, json } = await call(fetchImpl, "Twilio", `${base}/2010-04-01/Accounts/${encodeURIComponent(acct.accountSid)}/Calls.json?${qs}`, {
    method: "GET",
    headers: { authorization: `Basic ${Buffer.from(`${acct.accountSid}:${acct.authToken}`).toString("base64")}` },
    signal: AbortSignal.timeout(15_000),
  });
  const p = (json ?? {}) as { calls?: Array<{ sid?: string; status?: string; duration?: string | number | null; answered_by?: string | null; start_time?: string | null; date_created?: string | null }>; message?: string; code?: number | string };
  if (status >= 400 || !Array.isArray(p.calls)) {
    const msgText = p.message ? (p.code ? `${p.message} (Twilio ${p.code})` : p.message) : `Twilio answered ${status}`;
    throw new ChannelError(msgText, retryableStatus(status), p.code !== undefined ? String(p.code) : undefined);
  }
  const at = (c: { start_time?: string | null; date_created?: string | null }) => Date.parse(c.date_created ?? c.start_time ?? "");
  return p.calls
    .filter((c) => c.sid && c.status && (Number.isNaN(at(c)) || at(c) >= q.since.getTime() - 60_000))
    .sort((a, b) => (at(b) || 0) - (at(a) || 0))
    .map((c) => {
      const d = c.duration === null || c.duration === undefined || c.duration === "" ? null : Number(c.duration);
      return { sid: c.sid!, status: c.status!, duration: d !== null && Number.isFinite(d) ? d : null, answeredBy: c.answered_by ?? null };
    });
}

/** A Twilio account as its Account resource gives it (status: active, suspended or closed). */
export interface TwilioAccountInfo {
  sid: string;
  friendlyName: string | null;
  status: string;
}

/** ChannelError.code when Twilio refused the keys (HTTP 401, Twilio's error 20003 "Authenticate"). */
export const TWILIO_AUTH_FAILED = "auth_failed";

const twilioFailure = (status: number, p: { message?: string; code?: number | string }) => {
  const msgText = p.message ? (p.code ? `${p.message} (Twilio ${p.code})` : p.message) : `Twilio answered ${status}`;
  return new ChannelError(msgText, retryableStatus(status), status === 401 ? TWILIO_AUTH_FAILED : p.code !== undefined ? String(p.code) : undefined);
};

/**
 * Checks a salon's keys: GET /2010-04-01/Accounts/{Sid}.json with Basic auth (the SID and the Auth Token), Twilio's
 * Account resource reference ("Fetch an Account resource", twilio.com/docs/iam/api/account: the answer carries sid,
 * friendly_name and status, one of active, suspended or closed). Ours (Phase 18A: a salon's own Twilio for calls).
 * Wrong or revoked keys are HTTP 401 (Twilio's error 20003): a ChannelError with code TWILIO_AUTH_FAILED, not retryable.
 */
export async function twilioFetchAccount(fetchImpl: Fetch, acct: Pick<TwilioAccount, "accountSid" | "authToken">, base = "https://api.twilio.com"): Promise<TwilioAccountInfo> {
  const { status, json } = await call(fetchImpl, "Twilio", `${base}/2010-04-01/Accounts/${encodeURIComponent(acct.accountSid)}.json`, {
    method: "GET",
    headers: { authorization: `Basic ${Buffer.from(`${acct.accountSid}:${acct.authToken}`).toString("base64")}` },
    signal: AbortSignal.timeout(15_000),
  });
  const p = (json ?? {}) as { sid?: string; friendly_name?: string | null; status?: string; message?: string; code?: number | string };
  if (status >= 400 || !p.sid || !p.status) throw twilioFailure(status, p);
  return { sid: p.sid, friendlyName: p.friendly_name ?? null, status: p.status };
}

/** One of an account's numbers, as its IncomingPhoneNumber resource gives it. */
export interface TwilioIncomingNumber {
  /** PN… */
  sid: string;
  phoneNumber: string;
}

/**
 * Is this number in the account? GET /2010-04-01/Accounts/{AccountSid}/IncomingPhoneNumbers.json?PhoneNumber=…
 * (Twilio's IncomingPhoneNumber resource reference, "Read multiple IncomingPhoneNumber resources",
 * twilio.com/docs/phone-numbers/api/incomingphonenumber-resource: PhoneNumber filters the list, which comes under
 * incoming_phone_numbers, each with its sid and phone_number in E.164). PhoneNumber also matches part of a number, so
 * only an exact match counts. Null when the account doesn't have it.
 */
export async function twilioFindIncomingNumber(fetchImpl: Fetch, acct: Pick<TwilioAccount, "accountSid" | "authToken">, e164: string, base = "https://api.twilio.com"): Promise<TwilioIncomingNumber | null> {
  const qs = new URLSearchParams({ PhoneNumber: e164, PageSize: "20" }).toString();
  const { status, json } = await call(fetchImpl, "Twilio", `${base}/2010-04-01/Accounts/${encodeURIComponent(acct.accountSid)}/IncomingPhoneNumbers.json?${qs}`, {
    method: "GET",
    headers: { authorization: `Basic ${Buffer.from(`${acct.accountSid}:${acct.authToken}`).toString("base64")}` },
    signal: AbortSignal.timeout(15_000),
  });
  const p = (json ?? {}) as { incoming_phone_numbers?: Array<{ sid?: string; phone_number?: string }>; message?: string; code?: number | string };
  if (status >= 400 || !Array.isArray(p.incoming_phone_numbers)) throw twilioFailure(status, p);
  const hit = p.incoming_phone_numbers.find((n) => n.sid && n.phone_number === e164);
  return hit ? { sid: hit.sid!, phoneNumber: hit.phone_number! } : null;
}
