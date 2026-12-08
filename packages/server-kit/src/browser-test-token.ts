// The browser test call's one-time ticket (PLAN.md §5 `POST /agents/:id/test-call`, WS `/ws/browser-test`; review log
// #74, step 6). The API saves the test call and signs a short-lived ticket naming the salon and the call; the voice
// service checks it before it lets the browser's WebSocket in. Neither the AI calling agent (ai-agent-platform, commit
// 00bfc6a) nor Pronto has a browser test call, so this is ours. It reuses what the two services already share: the
// VOICE_INTERNAL_TOKEN secret (review log #75, the voice service's calls into the API), and the HMAC-SHA256 the Exotel
// stream URL already carries (apps/voice/src/telephony/twiml.ts `exotelStreamToken`, with a purpose prefix so one kind
// of signature can't stand in for another). The ticket isn't stored anywhere: it is used once because the call it
// names must still be ringing, and the voice service moves it to in progress atomically when the browser connects.
import { createHmac, timingSafeEqual } from "node:crypto";

export interface BrowserTestTicket {
  tenantId: string;
  callId: string;
  /** Epoch milliseconds after which the ticket is refused. */
  expiresAt: number;
}

/** Where the voice service listens for the browser's WebSocket; the ticket is the path's last segment. */
export const BROWSER_TEST_PATH = "/ws/browser-test";

/** ws(s)://<voice service>/ws/browser-test/<ticket>, from the voice service's public URL (as twiml.ts builds Twilio's). */
export function browserTestUrl(voicePublicUrl: string, ticket: string): string {
  const base = voicePublicUrl.replace(/\/$/, "").replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
  return `${base}${BROWSER_TEST_PATH}/${encodeURIComponent(ticket)}`;
}

const PURPOSE = "browser-test-call:";
const SHAPE = /^[A-Za-z0-9_-]{16,400}\.[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const mac = (secret: string, body: string) => createHmac("sha256", secret).update(`${PURPOSE}${body}`).digest("base64url");

/** `<base64url JSON>.<base64url HMAC>`: safe in a URL path. */
export function signBrowserTestTicket(secret: string, t: BrowserTestTicket): string {
  if (!secret) throw new Error("A secret is required to sign a browser test ticket");
  const body = Buffer.from(JSON.stringify({ t: t.tenantId, c: t.callId, e: t.expiresAt })).toString("base64url");
  return `${body}.${mac(secret, body)}`;
}

/** The ticket, if it is well formed, signed with `secret` and not expired; otherwise null. */
export function readBrowserTestTicket(secret: string, token: string, now = Date.now()): BrowserTestTicket | null {
  if (!secret || typeof token !== "string" || !SHAPE.test(token)) return null;
  const [body, sig] = token.split(".") as [string, string];
  const want = Buffer.from(mac(secret, body));
  const given = Buffer.from(sig);
  if (want.length !== given.length || !timingSafeEqual(want, given)) return null;
  let v: { t?: unknown; c?: unknown; e?: unknown };
  try {
    v = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as typeof v;
  } catch {
    return null;
  }
  if (typeof v.t !== "string" || typeof v.c !== "string" || typeof v.e !== "number" || !UUID.test(v.t) || !UUID.test(v.c)) return null;
  if (v.e <= now) return null;
  return { tenantId: v.t, callId: v.c, expiresAt: v.e };
}
