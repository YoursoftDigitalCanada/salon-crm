// MSG91 (India), from its own API reference, read 2026-12-08 (PLAN.md review log #51): neither Pronto nor the agent
// repo has it. "Send SMS": POST https://control.msg91.com/api/v5/flow with the headers `authkey`, `accept` and
// `content-type: application/json`, and the body { template_id, short_url, recipients: [{ mobiles: "919XXXXXXXXX",
// VAR1: … }] }; success is { "type": "success", "message": "<request id>" } (https://docs.msg91.com/sms/send-sms).
// Texts in India go through a DLT-approved template, so the salon's template carries the whole message in one variable.
import { call, ChannelError, type Fetch, retryableStatus, type SendResult } from "./errors";

export interface Msg91Account {
  /** The account's authkey (MSG91 panel → API). */
  authKey: string;
  /** The DLT-approved template (MSG91's template / flow id) whose one variable is the message. */
  templateId: string;
}

/** The template variable the message goes in: MSG91 names a template's variables VAR1, VAR2, … in the request. */
export const MSG91_VARIABLE = "VAR1";

/** MSG91's number format: the country code and number, digits only ("919XXXXXXXXX"), from our E.164. */
export const msg91Mobile = (e164: string) => e164.replace(/^\+/, "");

/** POST /api/v5/flow: one text, the message in the template's variable, without MSG91's link shortening. */
export async function msg91SendSms(fetchImpl: Fetch, acct: Msg91Account, msg: { to: string; body: string }, base = "https://control.msg91.com"): Promise<SendResult> {
  const { status, json } = await call(fetchImpl, "MSG91", `${base}/api/v5/flow`, {
    method: "POST",
    headers: { accept: "application/json", authkey: acct.authKey, "content-type": "application/json" },
    body: JSON.stringify({ template_id: acct.templateId, short_url: "0", recipients: [{ mobiles: msg91Mobile(msg.to), [MSG91_VARIABLE]: msg.body }] }),
  });
  const p = (json ?? {}) as { type?: string; message?: unknown };
  if (status >= 400 || p.type !== "success" || typeof p.message !== "string" || !p.message) {
    // The reference shows only the success answer: anything else is a failure, with MSG91's message when it gives one.
    const text = typeof p.message === "string" && p.message ? `${p.message} (MSG91)` : `MSG91 answered ${status}`;
    throw new ChannelError(text, retryableStatus(status));
  }
  return { providerId: p.message, status: "queued" };
}
