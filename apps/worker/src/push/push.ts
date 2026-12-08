// Phase 14 push.send (PLAN.md §2K "Notifications bell (in-app) + web push", §9): each new bell notification goes to
// every device of the people it is for. Sent with the `web-push` library (MPL-2.0), which does RFC 8291 message
// encryption and RFC 8292 VAPID signing, rather than our own crypto.
//
// - `send` (queued by the API's notifier once the notification commits) finds the people's devices and queues one
//   `deliver` per device, so a device that must be tried again never repeats the others.
// - `deliver`: 201 = done. 404 / 410 = the subscription is gone (RFC 8030 §7.3: a push to an expired subscription gets
//   404; push services answer 410 Gone for one that was removed): the row is deleted. 429 (RFC 8030 §8.4, with
//   Retry-After) and 5xx are tried again with backoff (at least Retry-After). Any other 4xx (400 bad request, 403 a key
//   the push service refuses, 413 payload too big) would fail again the same way: given up at once.
// - Before every send, retries included: the endpoint must still be a known push service on port 443 (no SSRF through a
//   stored URL; shared pushEndpointProblem), the subscription must still be the job's person's (an endpoint can move to
//   whoever signs in next on that browser), and that person must still be an active member of the job's salon.
// - A request web-push can't even build (a key that isn't a P-256 point…) fails the same way every time: the row is
//   deleted and the job given up, without a retry.
// - TTL 24 h (the library's default is four weeks; a day-old "you have a notification" is stale). Urgency normal.
// - The payload is a generic title, the salon's name and a link (lead's decision): no client's details pass through
//   the push service. The salon id comes too, because a subscription is a person's, across their salons.
import { type PrismaClient, withTenant } from "@salon/db";
import { type PushJob, type PushPayload, pushEndpointProblem, pushPayload } from "@salon/shared";
import { UnrecoverableError } from "bullmq";
import * as webpush from "web-push";

export const PUSH_TTL_SECONDS = 24 * 60 * 60;
export const DELIVER_ATTEMPTS = 6;
export const DELIVER_BACKOFF_MS = 10_000;

export interface PushTarget {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** A failed send: its HTTP status (0 for a network error) and, for 429/503, how long the push service asked us to wait. */
export class PushSendError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "PushSendError";
  }
}

/** web-push refused to build the request (bad keys, bad payload): nothing was sent, and trying again won't help. */
export class PushBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushBuildError";
  }
}

export interface PushTransport {
  /** Resolves with the push service's status (2xx); rejects with PushSendError. */
  send(target: PushTarget, payload: string): Promise<{ statusCode: number }>;
}

export interface VapidKeys {
  subject: string;
  publicKey: string;
  privateKey: string;
}

/** Retry-After as seconds or an HTTP date (RFC 9110 §10.2.3). */
export function retryAfterMs(v: unknown, now = Date.now()): number | null {
  const s = Array.isArray(v) ? v[0] : v;
  if (typeof s !== "string" || !s.trim()) return null;
  if (/^\d+$/.test(s.trim())) return Number(s.trim()) * 1000;
  const at = Date.parse(s);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** The real thing: web-push signs (VAPID) and encrypts (aes128gcm) and POSTs to the push service. */
export function webPushTransport(vapid: VapidKeys): PushTransport {
  return {
    async send(target, payload) {
      const options = { TTL: PUSH_TTL_SECONDS, urgency: "normal" as const, timeout: 15_000, vapidDetails: vapid };
      // Built first on its own: an error here happens before any network call (web-push validates keys and payload
      // in generateRequestDetails, which sendNotification calls too).
      try {
        webpush.generateRequestDetails(target, payload, options);
      } catch (err) {
        throw new PushBuildError(`push not built: ${String(err)}`);
      }
      try {
        const r = await webpush.sendNotification(target, payload, options);
        return { statusCode: r.statusCode };
      } catch (err) {
        if (err instanceof webpush.WebPushError) {
          const headers = (err.headers ?? {}) as Record<string, unknown>;
          throw new PushSendError(`push service answered ${err.statusCode}`, err.statusCode, retryAfterMs(headers["retry-after"]));
        }
        throw new PushSendError(`push not sent: ${String(err)}`, 0);
      }
    },
  };
}

/**
 * CHANNELS_MODE=fake: no network. The request is still built by web-push (so a bad key fails as it would), then kept
 * here instead of sent. A throwaway VAPID pair is made when none is set.
 */
export function fakePushTransport(vapid?: VapidKeys | null, keep: (r: { endpoint: string; payload: string }) => void = () => undefined): PushTransport & { sent: Array<{ endpoint: string; payload: string }> } {
  const keys = vapid ?? { subject: "mailto:push@salon.test", ...webpush.generateVAPIDKeys() };
  const sent: Array<{ endpoint: string; payload: string }> = [];
  return {
    sent,
    async send(target, payload) {
      try {
        webpush.generateRequestDetails(target, payload, { TTL: PUSH_TTL_SECONDS, vapidDetails: keys });
      } catch (err) {
        throw new PushBuildError(`push not built: ${String(err)}`);
      }
      const r = { endpoint: target.endpoint, payload };
      sent.push(r);
      keep(r);
      return { statusCode: 201 };
    },
  };
}

export interface PushDeps {
  prisma: PrismaClient;
  /** null: push is off (live mode without VAPID keys); jobs finish without sending. */
  transport: PushTransport | null;
  /** Queues one device's delivery. */
  enqueue(job: Extract<PushJob, { kind: "deliver" }>, jobId: string): Promise<void>;
  now?: () => Date;
  log?: (m: string) => void;
}

/** push.send: the people's devices, one delivery each. */
export async function fanOutPush(deps: PushDeps, job: Extract<PushJob, { kind: "send" }>, jobId: string): Promise<{ devices: number }> {
  if (!deps.transport) return { devices: 0 };
  const subs = await deps.prisma.pushSubscription.findMany({
    where: { userId: { in: job.userIds } },
    select: { id: true, userId: true, user: { select: { locale: true } } },
    orderBy: { createdAt: "asc" },
  });
  if (!subs.length) return { devices: 0 };
  const salon = await withTenant(deps.prisma, job.tenantId, (tx) => tx.tenant.findUnique({ where: { id: job.tenantId }, select: { name: true } }));
  if (!salon) return { devices: 0 };
  for (const s of subs) {
    const payload = pushPayload({ tenantId: job.tenantId, salon: salon.name, type: job.type, link: job.link, locale: s.user.locale, lowStockCount: job.lowStockCount });
    await deps.enqueue({ kind: "deliver", subscriptionId: s.id, userId: s.userId, tenantId: job.tenantId, payload }, `deliver-${jobId}-${s.id}`);
  }
  return { devices: subs.length };
}

export type DeliverOutcome = "sent" | "gone" | "expired" | "missing" | "off" | "moved" | "not-member" | "refused";

/** push.deliver: one device. Throws PushSendError to be tried again; UnrecoverableError to give up. */
export async function deliverPush(deps: PushDeps, job: { subscriptionId: string; userId?: string; tenantId?: string; payload: PushPayload }): Promise<DeliverOutcome> {
  if (!deps.transport) return "off";
  // A job queued before deliver jobs said whose they were can't be checked: dropped.
  if (!job.userId || !job.tenantId) return "missing";
  const sub = await deps.prisma.pushSubscription.findUnique({ where: { id: job.subscriptionId } });
  if (!sub) return "missing";
  // The endpoint moved to someone else since this was queued (same browser, another sign-in): not theirs to get.
  if (sub.userId !== job.userId) return "moved";
  // Checked on every attempt: a member removed (or a salon left) between tries gets nothing more from that salon.
  const tenantId = job.tenantId;
  const member = await withTenant(deps.prisma, tenantId, (tx) => tx.membership.findFirst({ where: { tenantId, userId: job.userId, status: "active" }, select: { id: true } }));
  if (!member) return "not-member";
  // Only known push services on 443 (also checked at subscribe; a row from before that check, or written another way).
  const problem = pushEndpointProblem(sub.endpoint);
  if (problem) {
    await deps.prisma.pushSubscription.deleteMany({ where: { id: sub.id, endpoint: sub.endpoint, userId: job.userId } });
    deps.log?.(`[push] subscription ${sub.id} refused (${problem}): deleted`);
    return "refused";
  }
  const now = deps.now?.() ?? new Date();
  if (sub.expiresAt && sub.expiresAt <= now) {
    await deps.prisma.pushSubscription.deleteMany({ where: { id: sub.id, endpoint: sub.endpoint, userId: job.userId } });
    return "expired";
  }
  const keys = sub.keys as { p256dh?: string; auth?: string };
  try {
    await deps.transport.send({ endpoint: sub.endpoint, keys: { p256dh: keys.p256dh ?? "", auth: keys.auth ?? "" } }, JSON.stringify(job.payload));
    return "sent";
  } catch (err) {
    if (err instanceof PushBuildError) {
      // Nothing went out and nothing will: the stored keys are unusable. This device's row goes; no retry.
      await deps.prisma.pushSubscription.deleteMany({ where: { id: sub.id, endpoint: sub.endpoint, userId: job.userId } });
      deps.log?.(`[push] subscription ${sub.id} unusable: deleted (${err.message})`);
      throw new UnrecoverableError(err.message);
    }
    const status = err instanceof PushSendError ? err.statusCode : 0;
    if (status === 404 || status === 410) {
      // The row is deleted only if it is still this person's: an upsert that moved the endpoint to someone else keeps
      // the same row id, so the id and endpoint alone would delete the new owner's subscription.
      await deps.prisma.pushSubscription.deleteMany({ where: { id: sub.id, endpoint: sub.endpoint, userId: job.userId } });
      deps.log?.(`[push] subscription ${sub.id} gone (${status}): deleted`);
      return "gone";
    }
    if (status === 429 || status >= 500 || status === 0) throw err;
    throw new UnrecoverableError(`push refused (${status}): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The wait before trying a device again: exponential from 10 s, never sooner than the push service's Retry-After. */
export function pushBackoff(attemptsMade: number, err: Error | undefined): number {
  const exp = DELIVER_BACKOFF_MS * 2 ** Math.max(0, attemptsMade - 1);
  const asked = err instanceof PushSendError && err.retryAfterMs !== null ? err.retryAfterMs : 0;
  return Math.min(Math.max(exp, asked), 6 * 60 * 60 * 1000);
}

/** Runs one push job. */
export async function handlePushJob(deps: PushDeps, job: { id?: string; data: PushJob }): Promise<unknown> {
  const d = job.data;
  switch (d.kind) {
    case "send":
      return fanOutPush(deps, d, job.id ?? `${Date.now()}`);
    case "deliver":
      return deliverPush(deps, d);
    default:
      throw new Error(`Unknown push job kind: ${String((d as { kind?: unknown }).kind)}`);
  }
}
