/**
 * Phase 14: web push (PLAN.md §2K "Notifications bell (in-app) + web push", §5.9 push_subscriptions, §6
 * `/push/subscribe`). A browser subscribes with what PushSubscription.toJSON() gives (MDN: endpoint, expirationTime,
 * keys p256dh and auth, base64url without padding); the API keeps it per person (not per salon), and the worker sends
 * each new bell notification to every device of the person through the `push` queue.
 */
import { z } from "zod";
import { LOCALES } from "./validation";

/** The worker's queue (shared Redis, QUEUE_PREFIX). */
export const PUSH_QUEUE = "push";

/**
 * `send` (push.send): one new bell notification for these people in this salon; the worker finds their devices and
 * queues one `deliver` per device, so a device that must be tried again (429, 5xx) never repeats the others.
 */
export type PushJob =
  | {
      kind: "send";
      tenantId: string;
      userIds: string[];
      /** The notification's kind (low_stock, chat_message…): the tag that lets a newer one replace an older one. */
      type: string;
      /** An in-app path ("/messages/<id>"), or null for the bell. */
      link: string | null;
      /** A low-stock run's one summary push ("N items are low") instead of one per item. */
      lowStockCount?: number;
    }
  /**
   * One device. `userId` and `tenantId` say whose and for which salon: the worker sends only while the subscription
   * still belongs to that person and they are still an active member of that salon (checked again on every retry).
   */
  | { kind: "deliver"; subscriptionId: string; userId: string; tenantId: string; payload: PushPayload };

/* ---------------- where a push may be sent (no SSRF through a stored endpoint) ---------------- */

/**
 * The push services browsers subscribe with. A subscription's endpoint is a URL the browser hands us and the worker
 * POSTs to, so only these hosts are accepted (at subscribe, and again before every send):
 * - fcm.googleapis.com: Chrome / Edge-Chromium / Opera (Chrome for Developers, "Web Push Interoperability Wins": VAPID
 *   subscriptions are on fcm.googleapis.com; the older android.googleapis.com needs a GCM key and is not accepted).
 * - push.services.mozilla.com and its subdomains: Firefox (Mozilla autopush docs, HTTP API examples).
 * - *.push.apple.com (includes web.push.apple.com): Safari (Apple, "Sending web push notifications in web apps and
 *   browsers": "allow access for https://*.push.apple.com").
 * - *.notify.windows.com: Windows Notification Service (Microsoft Learn, "Adding WNS Traffic to the Firewall
 *   Allowlist": CloudServiceDNS "*.notify.windows.com", port 443).
 */
export const PUSH_HOSTS_EXACT = ["fcm.googleapis.com", "push.services.mozilla.com"] as const;
export const PUSH_HOST_SUFFIXES = [".push.services.mozilla.com", ".push.apple.com", ".notify.windows.com"] as const;

/** Why this endpoint can't be pushed to, or null when it can: https, port 443, a known push service, no IP literal. */
export function pushEndpointProblem(endpoint: string): string | null {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return "endpoint must be a URL";
  }
  if (u.protocol !== "https:") return "endpoint must be an https URL";
  // The URL parser drops a default port, so anything left is not 443.
  if (u.port !== "") return "endpoint must use port 443";
  if (u.username || u.password) return "endpoint must not carry credentials";
  const host = u.hostname.toLowerCase();
  // The parser normalises every IPv4 spelling (0x7f.1, 2130706433…) to dotted decimal; IPv6 keeps its brackets.
  if (host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return "endpoint must not be an IP address";
  const known = (PUSH_HOSTS_EXACT as readonly string[]).includes(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s));
  return known ? null : "endpoint is not a known push service";
}

/** base64url (padding optional) → bytes, or null if it isn't base64url. Works in browsers and Node alike. */
export function base64urlBytes(s: string): Uint8Array | null {
  const t = s.replace(/=+$/, "");
  if (!/^[A-Za-z0-9_-]*$/.test(t) || t.length % 4 === 1) return null;
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const out = new Uint8Array(Math.floor((t.length * 6) / 8));
  let bits = 0;
  let acc = 0;
  let o = 0;
  for (const ch of t) {
    acc = (acc << 6) | A.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}

/** p256dh: an uncompressed P-256 point, exactly 65 bytes starting 0x04 (RFC 8291 §3.1, SEC1 §2.3.3). */
export function isP256dh(s: string): boolean {
  const b = base64urlBytes(s);
  return b !== null && b.length === 65 && b[0] === 0x04;
}
/** auth: exactly 16 bytes (RFC 8291 §3.2). */
export function isPushAuth(s: string): boolean {
  const b = base64urlBytes(s);
  return b !== null && b.length === 16;
}

/** The latest expiry a Date can hold (ECMAScript: ±8.64e15 ms); beyond it `new Date()` is Invalid Date. */
export const PUSH_EXPIRY_MAX = 8.64e15 - 1;

const b64url = (what: string, min: number, max: number, exact: (s: string) => boolean) =>
  z
    .string({ required_error: `${what} is missing` })
    .min(min, `${what} is not a valid key`)
    .max(max, `${what} is not a valid key`)
    .regex(/^[A-Za-z0-9_-]+={0,2}$/, `${what} is not a valid key`)
    .refine(exact, `${what} is not a valid key`);

/** POST /push/subscribe: PushSubscription.toJSON(). Only https push services. */
export const pushSubscribeSchema = z.object({
  endpoint: z
    .string({ required_error: "endpoint is missing" })
    .max(2048)
    .url("endpoint must be a URL")
    .refine((u) => u.startsWith("https://"), "endpoint must be an https URL")
    .superRefine((u, ctx) => {
      const why = pushEndpointProblem(u);
      if (why) ctx.addIssue({ code: z.ZodIssueCode.custom, message: why });
    }),
  // p256dh: an uncompressed P-256 point (65 bytes: 87 characters base64url); auth: 16 bytes (22 characters). Decoded
  // and checked exactly: a key of the right length that isn't one would only fail later, in the worker.
  keys: z.object({ p256dh: b64url("p256dh", 80, 100, isP256dh), auth: b64url("auth", 16, 32, isPushAuth) }),
  expirationTime: z.number().int().positive().max(PUSH_EXPIRY_MAX, "expirationTime is out of range").nullable().optional(),
});
export type PushSubscribe = z.infer<typeof pushSubscribeSchema>;

/** DELETE /push/subscribe: this device stops getting pushes (on sign-out, or the switch in Settings). */
export const pushUnsubscribeSchema = z.object({ endpoint: z.string().max(2048).url("endpoint must be a URL") });
export type PushUnsubscribe = z.infer<typeof pushUnsubscribeSchema>;

/**
 * What a push carries (lead's decision, Phase 14): a generic title, the salon's name and a link, never a client's
 * details: a push goes through the browser maker's push service and shows on a lock screen. The salon id comes along
 * because a subscription belongs to a person, who may be in several salons.
 */
export interface PushPayload {
  title: string;
  body: string;
  link: string;
  tenantId: string;
  tag: string;
}

/** The generic title, in the person's language. */
export const PUSH_TITLES: Record<(typeof LOCALES)[number], string> = {
  en: "You have a new notification",
  fr: "Vous avez une nouvelle notification",
  hi: "आपके लिए एक नई सूचना है",
  es: "Tienes una nueva notificación",
  pt: "Você tem uma nova notificação",
  it: "Hai una nuova notifica",
};

export function pushTitle(locale: string | null | undefined): string {
  return PUSH_TITLES[(LOCALES as readonly string[]).includes(locale ?? "") ? (locale as (typeof LOCALES)[number]) : "en"];
}

/**
 * An in-app path, or null: it starts with exactly one "/", and has no backslash (browsers read "/\evil.test" as
 * "//evil.test") and no control characters (a tab or newline inside "/\t/evil.test" is dropped by the URL parser).
 */
export function safeLink(l: string | null | undefined): string | null {
  if (!l || l.length > 500 || !l.startsWith("/") || l.startsWith("//")) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(l)) return null;
  return l;
}

/** A low-stock run's summary title: a count of products, no names (still nothing about a client). */
export const PUSH_LOW_STOCK: Record<(typeof LOCALES)[number], { one: string; other: string }> = {
  en: { one: "1 item is low on stock", other: "{{count}} items are low on stock" },
  fr: { one: "1 article est presque épuisé", other: "{{count}} articles sont presque épuisés" },
  hi: { one: "1 आइटम का स्टॉक कम है", other: "{{count}} आइटम का स्टॉक कम है" },
  es: { one: "1 artículo tiene poco stock", other: "{{count}} artículos tienen poco stock" },
  pt: { one: "1 item está com estoque baixo", other: "{{count}} itens estão com estoque baixo" },
  it: { one: "1 articolo è quasi esaurito", other: "{{count}} articoli sono quasi esauriti" },
};

export function pushLowStockTitle(locale: string | null | undefined, count: number): string {
  const l = (LOCALES as readonly string[]).includes(locale ?? "") ? (locale as (typeof LOCALES)[number]) : "en";
  const t = PUSH_LOW_STOCK[l];
  return count === 1 ? t.one : t.other.replace("{{count}}", String(count));
}

/** The payload for a notification: only in-app paths are followed when it is clicked. */
export function pushPayload(n: { tenantId: string; salon: string; type: string; link: string | null; locale?: string | null; lowStockCount?: number }): PushPayload {
  const link = safeLink(n.link) ?? "/";
  const title = n.lowStockCount ? pushLowStockTitle(n.locale, n.lowStockCount) : pushTitle(n.locale);
  return { title, body: n.salon, link, tenantId: n.tenantId, tag: `${n.tenantId}:${n.type}` };
}
