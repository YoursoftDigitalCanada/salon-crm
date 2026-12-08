// Who may call the voice service's webhooks. Twilio: X-Twilio-Signature over the webhook URL and its form fields
// (@salon/channels, as the agent's twilio-webhook.guard.ts). Exotel: copied from ai-agent-platform (commit 00bfc6a)
// apps/api/src/modules/telephony/exotel-signature.service.ts (validateRequest: HMAC-SHA256 hex of the raw body, of the
// sorted fields, or of the URL followed by the sorted fields; the header names from exotel-webhook.guard.ts).
import { createHmac, timingSafeEqual } from "node:crypto";

export type Params = Record<string, string | string[] | undefined>;

export function exotelSignatureValid(secret: string, input: { url: string; params?: Params; rawBody?: Buffer | string; signature?: string | null }): boolean {
  const signature = input.signature?.trim();
  if (!signature || !secret) return false;
  const candidates = [input.rawBody ? hmac(secret, input.rawBody) : null, hmac(secret, canonicalParams(input.params ?? {})), hmac(secret, `${input.url}${canonicalParams(input.params ?? {})}`)].filter(
    (c): c is string => Boolean(c),
  );
  return candidates.some((candidate) => secureCompare(signature, candidate));
}

export function exotelSignatureHeader(headers: Record<string, string | string[] | undefined>): string | undefined {
  for (const key of ["x-exotel-signature", "x-exotel-webhook-signature", "x-exotel-signature-sha256"]) {
    const header = headers[key];
    const value = Array.isArray(header) ? header[0] : header;
    if (value) return value;
  }
  return undefined;
}

/** The agent's normalizeParams: a form body as strings. */
export function formParams(value: unknown): Params {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, Array.isArray(v) ? v.map((x) => String(x)) : v === undefined ? undefined : String(v)]));
}

function hmac(secret: string, payload: Buffer | string) {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function canonicalParams(params: Params): string {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([key, value]) => (Array.isArray(value) ? value.map((entry) => `${key}=${entry}`) : [`${key}=${value ?? ""}`]))
    .join("&");
}

function secureCompare(left: string, right: string) {
  const l = Buffer.from(left.replace(/^sha256=/i, ""));
  const r = Buffer.from(right.replace(/^sha256=/i, ""));
  return l.length === r.length && timingSafeEqual(l, r);
}
