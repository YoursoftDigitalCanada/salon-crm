// Ported from the AI agent platform (apps/api/src/modules/twilio/twilio.service.ts sendSms / request / readTwilioError,
// and twilio/twilio-signature.service.ts): Programmable Messaging over its REST API with basic auth, and the
// X-Twilio-Signature check of status callbacks and incoming texts (HMAC-SHA1 of the URL plus the sorted form fields).
import { createHmac, timingSafeEqual } from "node:crypto";
import { call, ChannelError, type Fetch, retryableStatus, type SendResult } from "./errors";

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
