// voice.dial (PLAN.md §9: "Picks due outbound_calls, respecting per-tenant concurrency, 9:00–21:00 local, DND/opt-out,
// retries (busy/no answer → +2h, max 3)"). The claim is the agent's campaign dispatchNext pattern
// (ai-agent-platform commit 00bfc6a, apps/api/src/modules/campaign/campaign.service.ts: a conditional updateMany from the
// state the row is in, so of two workers one wins), and placing the call is its outbound-call.service.ts start
// (save the call first, then ask the provider, then keep the provider's call id; a provider error fails the attempt).
// Ours: the salons with due calls come from app_outbound_due (one row per salon, so one salon's queue never holds up
// another's); each salon is worked under a transaction advisory lock, so two workers never exceed its concurrency;
// a call outside 09:00–21:00 in the salon's zone (the booking's branch's, for a call about a booking) waits for the next
// 09:00; a promotional call to a DND number or without marketing consent, a client with no number, a call whose
// booking / time off / waitlist hold / workflow trigger no longer holds, or a missed-call callback after the client
// already got through are skipped with the reason; a row at its attempt cap fails; the call goes out from the salon's
// Twilio number that has a live AI agent. Calls stuck dialing are swept first (sweepStuck). Twilio's answer and status come to the voice
// service (twilio/outbound, twilio/outbound-status), which retries busy / no answer 2 hours on.
import { randomBytes } from "node:crypto";
import { CALL_NOT_FOUND, ChannelError, type Fetch, twilioFetchCall, twilioFindCalls, twilioStartCall, UNREACHABLE } from "@salon/channels";
import { type OutboundReason, pgErrorCode, PG, planUsage, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { CALL_REASON_TRIGGERS, callConsentOf, callReasonAllowed, isPromotionalCall, MARKETING_CALL_REASONS, OUTBOUND_RETRY_AFTER_MS, PROMOTIONAL_WORKFLOW_CALL_REASONS, OUTBOUND_STATUS_PATH, OUTBOUND_TWIML_PATH, outboundCallbackUrl, WORKFLOW_CALL_REASONS, type WorkflowCallReason, type WorkflowTrigger } from "@salon/shared";
import type { WorkerEnv } from "../env";
import { callingHours, hoursText, inCallingWindow, nextCallingStart } from "./calling-window";
import { NO_PLATFORM_TWILIO, NO_SALON_TWILIO, type TwilioKeys, twilioKeysFor } from "./twilio-account";

/** A call that has had no word from Twilio for this long no longer counts against the salon's concurrency. */
export const STALE_DIALING_MS = 60 * 60_000;
/** A claimed call Twilio never gave a CallSid for (it never answered us) is tried again after this long (review item 2). */
export const NO_SID_STALE_MS = 10 * 60_000;
/** An answered call (in_progress) with no word from Twilio for this long is read back from Twilio. */
export const IN_PROGRESS_STALE_MS = 4 * 60 * 60_000;
/** Twilio's API was down or busy: the attempt is tried again this much later. */
export const PROVIDER_RETRY_MS = 5 * 60_000;
/** Due calls looked at per salon per run. */
const PER_TENANT = 50;
/** No Twilio number with a live AI agent: the call is tried again this much later (Phase 13 review item 3)… */
export const NO_LINE_RETRY_MS = 60 * 60_000;
/** …and skipped once it has waited this long since it was first due without one. */
export const NO_LINE_GIVE_UP_MS = 24 * 60 * 60_000;
/** Phase 13 review item 2: promotional calls (isPromotionalCall), as a Prisma filter. */
const PROMOTIONAL = { OR: [{ reason: { in: [...MARKETING_CALL_REASONS] } }, { source: "workflow", reason: { in: [...PROMOTIONAL_WORKFLOW_CALL_REASONS] } }] };
/** The lines promotional calls may hold: all but one, so a reminder or callback always finds one (with 2 or more). */
export const promotionalLines = (concurrency: number) => Math.max(1, concurrency - 1);

export interface DialDeps {
  prisma: PrismaClient;
  /** ENCRYPTION_KEY (Phase 18A): reads a salon's own Twilio account for the calls from its own numbers. */
  env: Pick<WorkerEnv, "VOICE_PUBLIC_URL" | "TWILIO_ACCOUNT_SID" | "TWILIO_AUTH_TOKEN" | "TWILIO_MACHINE_DETECTION" | "TWILIO_MACHINE_DETECTION_TIMEOUT" | "VOICE_TENANT_CONCURRENCY" | "ENCRYPTION_KEY">;
  /** Twilio (CHANNELS_MODE=live) or a stand-in. */
  fetch: Fetch;
  now?: () => Date;
  log?: (m: string) => void;
}

export interface DialResult {
  dialled: number;
  skipped: number;
  rescheduled: number;
  failed: number;
  /** Stuck dialing rows settled by the sweep. */
  swept: number;
  /** Twilio never answered the create: left dialing for the sweep. */
  uncertain?: number;
}

interface Placement {
  tenantId: string;
  outboundId: string;
  callId: string;
  from: string;
  to: string;
  /** Phase 18A: the number is in the salon's own Twilio account (placed with its keys), else the platform's. */
  ownAccount: boolean;
}

/** One run: first the calls stuck dialing (sweepStuck), then every salon with due calls, each up to its free lines. */
export async function dialDue(d: DialDeps): Promise<DialResult> {
  const now = (d.now ?? (() => new Date()))();
  const result: DialResult = { dialled: 0, skipped: 0, rescheduled: 0, failed: 0, swept: 0 };
  // Phase 18A: whose keys place a call (the salon's own Twilio for its own numbers, else the platform's), read once per run.
  const keys = twilioKeysFor(d);
  try {
    await sweepStuck(d, now, result, keys);
  } catch (err) {
    d.log?.(`voice.dial sweep: ${err instanceof Error ? err.message : String(err)}`);
  }
  const tenants = await d.prisma.$queryRaw<Array<{ tenant_id: string }>>`SELECT tenant_id FROM app_outbound_due(${now}, 500)`;
  for (const { tenant_id: tenantId } of tenants) {
    try {
      const placements = await claimForTenant(d, tenantId, now, result);
      for (const p of placements) await place(d, p, now, result, keys);
    } catch (err) {
      d.log?.(`voice.dial ${tenantId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}

/**
 * Under the salon's lock: what can go now, claimed, each with its call row. Phase 13 review item 2: service calls
 * (reminders, callbacks, …) are looked at before promotional ones, each oldest first, and promotional calls hold at
 * most promotionalLines(concurrency) lines, so a campaign never takes the line a reminder needs.
 */
async function claimForTenant(d: DialDeps, tenantId: string, now: Date, result: DialResult): Promise<Placement[]> {
  return withTenant(d.prisma, tenantId, async (tx) => {
    await lock(tx, tenantId);
    const since = new Date(now.getTime() - STALE_DIALING_MS);
    const live = { tenantId, deletedAt: null, status: { in: ["dialing" as const, "in_progress" as const] }, claimedAt: { gt: since } };
    const active = await tx.outboundCall.count({ where: live });
    const activePromo = await tx.outboundCall.count({ where: { ...live, ...PROMOTIONAL } });
    let slots = d.env.VOICE_TENANT_CONCURRENCY - active;
    let promoSlots = Math.min(slots, promotionalLines(d.env.VOICE_TENANT_CONCURRENCY) - activePromo);
    const dueWhere = { tenantId, deletedAt: null, status: "pending" as const, scheduledAt: { lte: now } };
    const include = {
      client: { select: { id: true, phoneE164: true, deletedAt: true, optInMarketing: true, optInEmail: true, optInSms: true, optInWhatsapp: true, marketingUnsubscribedAt: true, lastVisitAt: true } },
      campaign: { select: { deletedAt: true } },
    } as const;
    const orderBy = [{ scheduledAt: "asc" as const }, { id: "asc" as const }];
    const service = await tx.outboundCall.findMany({ where: { ...dueWhere, NOT: PROMOTIONAL }, orderBy, take: PER_TENANT, include });
    const promo = await tx.outboundCall.findMany({ where: { ...dueWhere, ...PROMOTIONAL }, orderBy, take: PER_TENANT, include });
    const due = [...service, ...promo];
    if (!due.length) return [];
    const salon = await salonOf(tx, tenantId);
    const number = await tx.phoneNumber.findFirst({
      where: { tenantId, deletedAt: null, status: "active", provider: "twilio", agent: { is: { deletedAt: null, status: "live" } } },
      // Phase 18A: the salon's own Twilio numbers first (its own account places its calls), then the oldest.
      orderBy: [{ ownAccount: "desc" }, { createdAt: "asc" }],
      select: { id: true, e164: true, agentId: true, ownAccount: true },
    });
    const placements: Placement[] = [];
    for (const o of due) {
      // Review item 16: a row already at its cap is never dialled again.
      if (o.attempts >= o.maxAttempts) {
        const f = await tx.outboundCall.updateMany({ where: { id: o.id, status: "pending" }, data: { status: "failed", statusReason: "max_attempts" } });
        result.failed += f.count;
        continue;
      }
      const promotional = isPromotionalCall(o);
      const ref = await refOf(tx, tenantId, o);
      // Review item 13: a call about a booking keeps that booking's branch's hours; else the salon's.
      const zone = ref.zone ?? salon.zone;
      const hours = callingHours(salon.country, promotional);
      if (!inCallingWindow(now, zone, hours)) {
        const moved = await tx.outboundCall.updateMany({ where: { id: o.id, status: "pending" }, data: { scheduledAt: nextCallingStart(now, zone, hours), statusReason: `Outside calling hours (${hoursText(now, zone, hours)})` } });
        result.rescheduled += moved.count;
        continue;
      }
      if (!number) {
        // Review item 3: no number or no live agent is the salon's to fix, not the call's: it waits an hour at a time,
        // and is skipped only 24 hours after it was first due without one (no_line_since). A call that must not go is
        // skipped as ever.
        const why = await skipReason(tx, tenantId, o, ref, now, salon.country);
        const since = o.noLineSince ?? o.scheduledAt;
        const giveUp = !why && now.getTime() - since.getTime() >= NO_LINE_GIVE_UP_MS;
        const r = await tx.outboundCall.updateMany({
          where: { id: o.id, status: "pending" },
          data: why || giveUp
            ? { status: "skipped", statusReason: why ?? "No Twilio number with a live AI agent" }
            : { scheduledAt: new Date(now.getTime() + NO_LINE_RETRY_MS), noLineSince: since, statusReason: "No Twilio number with a live AI agent" },
        });
        if (why || giveUp) result.skipped += r.count;
        else result.rescheduled += r.count;
        continue;
      }
      // A call that must not go is skipped whether or not a line is free (it never takes one): with service calls
      // looked at first, a due row behind a busy line is still settled in this run.
      const why = await skipReason(tx, tenantId, o, ref, now, salon.country);
      if (why) {
        const s = await tx.outboundCall.updateMany({ where: { id: o.id, status: "pending" }, data: { status: "skipped", statusReason: why } });
        result.skipped += s.count;
        continue;
      }
      if (slots <= 0 || (promotional && promoSlots <= 0)) continue;
      const won = await tx.outboundCall.updateMany({ where: { id: o.id, status: "pending" }, data: { status: "dialing", attempts: { increment: 1 }, claimedAt: now, statusReason: null, noLineSince: null } });
      if (won.count !== 1) continue;
      const call = await tx.call.create({
        data: { tenantId, agentId: number.agentId, phoneNumberId: number.id, ownAccount: number.ownAccount, direction: "outbound", fromE164: number.e164, toE164: o.client.phoneE164!, clientId: o.clientId, provider: "twilio", status: "ringing", startedAt: now },
      });
      await tx.outboundCall.update({ where: { id: o.id }, data: { callId: call.id } });
      placements.push({ tenantId, outboundId: o.id, callId: call.id, from: number.e164, to: o.client.phoneE164!, ownAccount: number.ownAccount });
      slots--;
      if (promotional) promoSlots--;
    }
    return placements;
  });
}

const lock = (tx: Tx, tenantId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`voice.dial:${tenantId}`}, 0))`;

type DueRow = {
  id: string;
  reason: OutboundReason;
  source: string;
  refType: string | null;
  refId: string | null;
  dedupeKey: string | null;
  createdAt: Date;
  campaign: { deletedAt: Date | null } | null;
  client: { id: string; phoneE164: string | null; deletedAt: Date | null; optInMarketing: boolean; optInEmail: boolean; optInSms: boolean; optInWhatsapp: boolean; marketingUnsubscribedAt: Date | null; lastVisitAt: Date | null };
};

type Appt = { id: string; status: string; startsAt: Date; deletedAt: Date | null; clientId: string | null; branch: { timezone: string } };
/** What the queued call is about, loaded once: its booking (directly, or a workflow run's subject), waitlist entry or workflow. */
interface Ref {
  zone: string | null;
  appointment: Appt | null;
  waitlist: { status: string; offerStartsAt: Date | null; offerExpiresAt: Date | null; deletedAt: Date | null } | null;
  trigger: string | null;
}

const apptSelect = { id: true, status: true, startsAt: true, deletedAt: true, clientId: true, branch: { select: { timezone: true } } } as const;

async function refOf(tx: Tx, tenantId: string, o: DueRow): Promise<Ref> {
  const ref: Ref = { zone: null, appointment: null, waitlist: null, trigger: null };
  if (!o.refId) return ref;
  if (o.refType === "appointment") {
    ref.appointment = await tx.appointment.findFirst({ where: { tenantId, id: o.refId }, select: apptSelect });
  } else if (o.refType === "workflow_run") {
    const run = await tx.workflowRun.findFirst({ where: { tenantId, id: o.refId }, select: { subjectType: true, subjectId: true, workflow: { select: { triggerType: true } } } });
    ref.trigger = run?.workflow.triggerType ?? null;
    if (run?.subjectType === "appointment") ref.appointment = await tx.appointment.findFirst({ where: { tenantId, id: run.subjectId }, select: apptSelect });
  } else if (o.refType === "waitlist") {
    const w = await tx.waitlist.findFirst({ where: { tenantId, id: o.refId }, select: { status: true, offerStartsAt: true, offerExpiresAt: true, deletedAt: true, branch: { select: { timezone: true } } } });
    if (w) {
      ref.waitlist = w;
      ref.zone = w.branch?.timezone ?? null;
    }
  }
  if (ref.appointment) ref.zone = ref.appointment.branch.timezone;
  return ref;
}

/** Promotional calls (review items 1 and 8): now in @salon/shared, so the API can tell them apart too. */
export { isPromotionalCall };

const LIVE_BOOKING = ["pending", "confirmed"];

/** Why this call must not go (null: it may). */
async function skipReason(tx: Tx, tenantId: string, o: DueRow, ref: Ref, now: Date, country: string): Promise<string | null> {
  const phone = o.client.phoneE164;
  if (o.client.deletedAt || !phone || !phone.startsWith("+")) return "The client has no phone number";
  // Phase 16: the AI makes the call, on the plan's AI call minutes for this month (none on a plan without the AI).
  const ai = (await planUsage(tx, tenantId, now)).find((u) => u.metric === "aiMinutes");
  if (ai && ai.hardLimit !== null && ai.used >= ai.hardLimit) return "The plan's AI call minutes for this month are used up";
  // Phase 13 review item 1: a deleted campaign's calls don't go (remove() cancels them; this covers a race).
  if (o.reason === "CAMPAIGN" && o.campaign?.deletedAt) return "The campaign was deleted";
  if (o.reason === "MISSED_CALL_CALLBACK") {
    // The client rang again (and got through), or we already called them back and got through, after the missed call.
    const missed = o.refType === "call" && o.refId ? await tx.call.findFirst({ where: { id: o.refId }, select: { createdAt: true } }) : null;
    const after = missed?.createdAt ?? o.createdAt;
    const again = await tx.call.findFirst({
      where: { tenantId, direction: "inbound", fromE164: phone, status: { in: ["in_progress", "completed"] }, createdAt: { gt: after } },
      select: { id: true },
    });
    if (again) return "The client called again";
    const back = await tx.call.findFirst({ where: { tenantId, direction: "outbound", toE164: phone, status: "completed", createdAt: { gt: after } }, select: { id: true } });
    return back ? "The client was already called back" : null;
  }
  const stale = recheck(o, ref, now) ?? (o.reason === "STAFF_ABSENCE_RESCHEDULE" ? await staffAbsenceStale(tx, tenantId, o, ref, now) : null);
  if (stale) return stale;
  if (isPromotionalCall(o)) {
    // The national do-not-call registry (TRAI DND, dnd_registry_cache).
    const dnd = await tx.dndCache.findUnique({ where: { e164: phone }, select: { isDnd: true } });
    if (dnd?.isDnd) return "The number is on the do-not-call registry (DND)";
    // Review item 5: in Canada only express consent (the stricter reading, to be confirmed with the user).
    const c = callConsentOf(o.client, now.getTime(), country);
    if (!c.ok) return c.reason;
  }
  // Review item 8 / log #67: a package or membership ending is not marketing, but an unsubscribe still stops it.
  if (o.reason === "PACKAGE_EXPIRY" && o.client.marketingUnsubscribedAt) return "The client unsubscribed";
  return null;
}

/** Review item 4: what the call was queued for still holds when it is dialled (null), else why not. */
function recheck(o: DueRow, ref: Ref, now: Date): string | null {
  // A workflow's call: its reason must still suit the workflow's trigger, whatever the reason (review: before the
  // per-reason checks, so REMINDER / NO_SHOW / WAITLIST_OFFER get it too).
  if (o.source === "workflow" && ref.trigger) {
    const reason = o.reason.toLowerCase() as WorkflowCallReason;
    if ((WORKFLOW_CALL_REASONS as readonly string[]).includes(reason) && !callReasonAllowed(reason, ref.trigger as WorkflowTrigger)) return CALL_REASON_TRIGGERS[reason].message;
  }
  const a = ref.appointment;
  switch (o.reason) {
    case "REMINDER":
      if (o.refType !== "appointment") return null;
      if (!a || a.deletedAt || !LIVE_BOOKING.includes(a.status)) return "The booking is no longer on";
      return a.startsAt > now ? null : "The booking has already started";
    case "NO_SHOW":
      if (o.refType !== "appointment" && !(o.refType === "workflow_run" && a)) return null;
      return a && !a.deletedAt && a.status === "no_show" ? null : "The booking is no longer marked as a no-show";
    case "STAFF_ABSENCE_RESCHEDULE":
      return null; // staffAbsenceStale (it needs the database)
    case "WAITLIST_OFFER": {
      if (o.refType !== "waitlist") return null;
      const w = ref.waitlist;
      if (!w || w.deletedAt || w.status !== "offered" || !w.offerExpiresAt || w.offerExpiresAt <= now) return "The waitlist offer is no longer held";
      // The key names the time offered: a newer offer on the same entry is a different call.
      if (o.dedupeKey?.startsWith("waitlist_call:") && (!w.offerStartsAt || o.dedupeKey !== waitlistCallKey(o.refId!, w.offerStartsAt))) return "The waitlist offer is no longer held";
      return null;
    }
    default:
      return null;
  }
}

/** The dedupe key of the one call about a waitlist offer (scans.ts queues it; recheck compares it). */
export const waitlistCallKey = (entryId: string, offerStartsAt: Date) => `waitlist_call:${entryId}:${offerStartsAt.toISOString()}`;

/**
 * Review item 4, STAFF_ABSENCE_RESCHEDULE (key staff_absence:<time off>:<client>, ref the first affected booking): the
 * time off is still there, and the booking is still on, ahead, with that stylist, and still overlapping it.
 */
async function staffAbsenceStale(tx: Tx, tenantId: string, o: DueRow, ref: Ref, now: Date): Promise<string | null> {
  const timeOffId = o.dedupeKey?.startsWith("staff_absence:") ? o.dedupeKey.split(":")[1] : undefined;
  if (!timeOffId || o.refType !== "appointment") return null;
  const off = await tx.staffTimeOff.findFirst({ where: { tenantId, id: timeOffId, deletedAt: null }, select: { staffId: true, startsAt: true, endsAt: true } });
  if (!off) return "The time off was removed";
  const a = ref.appointment;
  if (!a || a.deletedAt || !LIVE_BOOKING.includes(a.status) || a.startsAt <= now) return "The booking is no longer on";
  const clash = await tx.appointmentItem.findFirst({ where: { tenantId, appointmentId: a.id, deletedAt: null, staffId: off.staffId, startsAt: { lt: off.endsAt }, endsAt: { gt: off.startsAt } }, select: { id: true } });
  return clash ? null : "The booking no longer clashes with the time off";
}

/** The salon's zone: its default (else oldest active) branch's, as the booking page and salon-hours.ts use; else the salon's. And its country. */
async function salonOf(tx: Tx, tenantId: string): Promise<{ zone: string; country: string }> {
  const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true, country: true } });
  const b = await tx.branch.findFirst({ where: { tenantId, deletedAt: null, isActive: true }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { timezone: true } });
  return { zone: b?.timezone ?? t.timezone, country: t.country };
}

/**
 * Ask Twilio to place it; keep Twilio's call id, or end the attempt with Twilio's reason. Review item 3: when Twilio
 * never answered (a network error or our timeout, ChannelError code UNREACHABLE) the call may have gone out, so the
 * row is left dialing for sweepStuck rather than requeued (a requeue could ring the client twice). Saving the CallSid
 * is outside the try: a database error there must not requeue a call Twilio placed.
 */
async function place(d: DialDeps, p: Placement, now: Date, result: DialResult, keys: KeysFor): Promise<void> {
  const url = (path: string) => outboundCallbackUrl(d.env.VOICE_PUBLIC_URL, path, p.tenantId, p.callId);
  let sid: string;
  try {
    // Phase 18A: the account the number is in: the salon's own Twilio, or the platform's.
    const acct = await keys(p.tenantId, p.ownAccount);
    if (!acct) throw new ChannelError(p.ownAccount ? NO_SALON_TWILIO : NO_PLATFORM_TWILIO, false);
    const r = await twilioStartCall(
      d.fetch,
      acct,
      { to: p.to, from: p.from, url: url(OUTBOUND_TWIML_PATH), statusCallback: url(OUTBOUND_STATUS_PATH), machineDetection: d.env.TWILIO_MACHINE_DETECTION, machineDetectionTimeout: d.env.TWILIO_MACHINE_DETECTION_TIMEOUT },
    );
    sid = r.sid;
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    // No answer from Twilio (network error, timeout, a 502 / 504 from a gateway), or anything else that isn't Twilio's
    // own answer: the call may have been placed.
    if (!(err instanceof ChannelError) || err.code === UNREACHABLE) {
      result.uncertain = (result.uncertain ?? 0) + 1;
      d.log?.(`voice.dial ${p.outboundId}: ${message} (left dialing for the sweep)`);
      return;
    }
    const retryable = err.retryable;
    await withTenant(d.prisma, p.tenantId, async (tx) => {
      await tx.call.updateMany({ where: { id: p.callId, status: "ringing" }, data: { status: "failed", endReason: `failed: ${message}`.slice(0, 200), endedAt: now } });
      const o = await tx.outboundCall.findFirst({ where: { id: p.outboundId }, select: { attempts: true, maxAttempts: true } });
      const again = retryable && o !== null && o.attempts < o.maxAttempts;
      await tx.outboundCall.updateMany({
        where: { id: p.outboundId, status: "dialing" },
        data: again ? { status: "pending", scheduledAt: new Date(now.getTime() + PROVIDER_RETRY_MS), claimedAt: null, statusReason: `Twilio: ${message}` } : { status: "failed", statusReason: `Twilio: ${message}` },
      });
    });
    result.failed++;
    d.log?.(`voice.dial ${p.outboundId}: ${message}`);
    return;
  }
  result.dialled++;
  await withTenant(d.prisma, p.tenantId, (tx) => tx.call.updateMany({ where: { id: p.callId, providerCallSid: null }, data: { providerCallSid: sid } })).catch((err: unknown) => {
    // The status callback may have taken it first (outboundCallRow); anything else is logged, never a requeue.
    if (pgErrorCode(err) !== PG.uniqueViolation) d.log?.(`voice.dial ${p.outboundId}: CallSid ${sid} not saved: ${err instanceof Error ? err.message : String(err)}`);
  });
}

/**
 * Review item 2: calls stuck. One Twilio never gave a CallSid for (NO_SID_STALE_MS after the claim: its create got no
 * answer) is first looked for at Twilio (twilioFindCalls: calls to that number from ours since the claim); found, it is
 * settled from Twilio's status; not found, it is tried again, or failed at its cap. One with a CallSid that has had no
 * word for STALE_DIALING_MS (dialing), or IN_PROGRESS_STALE_MS (answered, in progress), is read back from Twilio
 * (twilioFetchCall) and settled as the status callback would have (incoming-calls.ts outboundStatus). Either way the
 * call row left ringing is closed. Salons come from app_outbound_stuck (ids only).
 */
type KeysFor = (tenantId: string, ownAccount: boolean) => Promise<TwilioKeys | null>;

async function sweepStuck(d: DialDeps, now: Date, result: DialResult, keys: KeysFor): Promise<void> {
  const noSidBefore = new Date(now.getTime() - NO_SID_STALE_MS);
  const sidBefore = new Date(now.getTime() - STALE_DIALING_MS);
  const liveBefore = new Date(now.getTime() - IN_PROGRESS_STALE_MS);
  // Phase 18A: each call is read back from the account it was placed with (its number's: the salon's own or the
  // platform's; the platform's as before, even when not set: Twilio refuses and the row is asked again next run).
  // Phase 18 review: as kept on the call (calls.own_account), so a number removed since doesn't change it.
  const acctOf = async (tenantId: string, ownAccount: boolean) => (ownAccount ? keys(tenantId, true) : { accountSid: d.env.TWILIO_ACCOUNT_SID ?? "", authToken: d.env.TWILIO_AUTH_TOKEN ?? "" });
  const tenants = await d.prisma.$queryRaw<Array<{ tenant_id: string }>>`SELECT tenant_id FROM app_outbound_stuck(${noSidBefore}, ${liveBefore}, 500)`;
  for (const { tenant_id: tenantId } of tenants) {
    const { fetchLater, lookFor } = await withTenant(d.prisma, tenantId, async (tx) => {
      await lock(tx, tenantId);
      const rows = await tx.outboundCall.findMany({
        where: { tenantId, deletedAt: null, OR: [{ status: "dialing", claimedAt: { lt: noSidBefore } }, { status: "in_progress", updatedAt: { lt: liveBefore } }] },
        select: { id: true, status: true, attempts: true, maxAttempts: true, claimedAt: true, callId: true, call: { select: { id: true, providerCallSid: true, toE164: true, fromE164: true, ownAccount: true } } },
        take: PER_TENANT,
      });
      const fetchLater: Stuck[] = [];
      const lookFor: Array<Stuck & { to: string; from: string; since: Date }> = [];
      for (const o of rows) {
        const base = { outboundId: o.id, callId: o.callId ?? "", attempts: o.attempts, maxAttempts: o.maxAttempts, from_: o.status as "dialing" | "in_progress", ownAccount: Boolean(o.call?.ownAccount) };
        const sid = o.call?.providerCallSid;
        if (sid) {
          if (o.status === "in_progress" || o.claimedAt! < sidBefore) fetchLater.push({ ...base, sid });
        } else if (o.status === "dialing" && o.call) lookFor.push({ ...base, sid: "", to: o.call.toE164, from: o.call.fromE164, since: o.claimedAt! });
        else if (o.status === "dialing") result.swept += await requeueUnplaced(tx, base, now);
      }
      return { fetchLater, lookFor };
    });
    for (const f of lookFor) {
      try {
        const acct = await acctOf(tenantId, Boolean(f.ownAccount));
        if (!acct) throw new Error(NO_SALON_TWILIO);
        const found = await twilioFindCalls(d.fetch, acct, { to: f.to, from: f.from, since: f.since });
        // Twilio did place it: the first of its calls not already ours under another row gets its CallSid kept, and
        // the row is settled from Twilio's status. None: it never went out.
        let claimed: (typeof found)[number] | null = null;
        let gone = false;
        for (const t of found) {
          const n = await withTenant(d.prisma, tenantId, (tx) => tx.call.updateMany({ where: { id: f.callId, providerCallSid: null }, data: { providerCallSid: t.sid } })).then(
            (r) => r.count,
            (err: unknown) => {
              if (pgErrorCode(err) === PG.uniqueViolation) return -1; // that call is another row's
              throw err;
            },
          );
          if (n === 1) claimed = t;
          if (n === 0) gone = true; // the row got its CallSid meanwhile: the next run reads it back
          if (n >= 0) break;
        }
        if (claimed) result.swept += await settle(d, tenantId, f, claimed.status, claimed.duration, now);
        else if (!gone) result.swept += await withTenant(d.prisma, tenantId, (tx) => requeueUnplaced(tx, f, now));
      } catch (err) {
        // Twilio can't be asked now: left as it is, asked again next run (never dialled twice on a guess).
        d.log?.(`voice.dial sweep ${f.outboundId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const f of fetchLater) {
      try {
        const acct = await acctOf(tenantId, Boolean(f.ownAccount));
        if (!acct) throw new Error(NO_SALON_TWILIO);
        const c = await twilioFetchCall(d.fetch, acct, f.sid);
        result.swept += await settle(d, tenantId, f, c.status, c.duration, now);
      } catch (err) {
        if (err instanceof ChannelError && err.code === CALL_NOT_FOUND) {
          // Twilio has no such call: it never went out.
          result.swept += await settle(d, tenantId, f, "failed", null, now);
        } else d.log?.(`voice.dial sweep ${f.outboundId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

interface Stuck {
  outboundId: string;
  callId: string;
  sid: string;
  attempts: number;
  maxAttempts: number;
  /** The status the row is stuck in: settle only moves it from there. */
  from_: "dialing" | "in_progress";
  /** Phase 18A: its number is in the salon's own Twilio account. */
  ownAccount?: boolean;
}

/** A call Twilio has no record of: its call row closed, the row tried again (due now) or failed at its cap. */
async function requeueUnplaced(tx: Tx, o: Pick<Stuck, "outboundId" | "callId" | "attempts" | "maxAttempts">, now: Date): Promise<number> {
  if (o.callId) await tx.call.updateMany({ where: { id: o.callId, status: "ringing" }, data: { status: "failed", endReason: "failed: no answer from Twilio", endedAt: now } });
  const again = o.attempts < o.maxAttempts;
  return (
    await tx.outboundCall.updateMany({
      where: { id: o.outboundId, status: "dialing" },
      data: again ? { status: "pending", scheduledAt: now, claimedAt: null, statusReason: "No answer from Twilio" } : { status: "failed", statusReason: "No answer from Twilio" },
    })
  ).count;
}

/** A status read back from Twilio, saved as incoming-calls.ts outboundStatus saves the callback. 1 if the row moved on. */
async function settle(d: DialDeps, tenantId: string, f: Stuck, status: string, duration: number | null, now: Date): Promise<number> {
  return withTenant(d.prisma, tenantId, async (tx) => {
    const where = { id: f.outboundId, status: f.from_ };
    if (status === "completed") {
      // A call stuck in progress whose stream never saved its end is closed too.
      await tx.call.updateMany({ where: { id: f.callId, status: { in: ["ringing", "voicemail", "in_progress"] }, endedAt: null }, data: { status: "completed", endReason: "completed", endedAt: now, durationS: duration } });
      return (await tx.outboundCall.updateMany({ where, data: { status: "completed" } })).count;
    }
    if (status === "busy" || status === "no-answer") {
      await tx.call.updateMany({ where: { id: f.callId, status: "ringing" }, data: { status: status === "busy" ? "busy" : "no_answer", endReason: status, endedAt: now } });
      const retry = f.attempts < f.maxAttempts;
      return (
        await tx.outboundCall.updateMany({
          where,
          data: retry ? { status: "pending", scheduledAt: new Date(now.getTime() + OUTBOUND_RETRY_AFTER_MS), statusReason: status, claimedAt: null } : { status: "failed", statusReason: `${status} (attempt ${f.attempts} of ${f.maxAttempts})` },
        })
      ).count;
    }
    if (status === "failed" || status === "canceled") {
      await tx.call.updateMany({ where: { id: f.callId, status: { in: ["ringing", "in_progress"] } }, data: { status: status === "failed" ? "failed" : "cancelled", endReason: status, endedAt: now } });
      return (await tx.outboundCall.updateMany({ where, data: { status: "failed", statusReason: status } })).count;
    }
    // queued, ringing, in-progress: still live. It holds its line again and is read back later.
    await tx.outboundCall.updateMany({ where, data: { claimedAt: now } });
    return 0;
  });
}

/**
 * CHANNELS_MODE=fake: Twilio's Calls API played locally (ours). Creating a call queues it with a made-up CallSid;
 * reading one back (GET Calls/{Sid}.json, the sweep) answers `fetchStatus` (default completed, 0 seconds); listing
 * calls (GET Calls.json?To=…, the sweep's look for an unanswered create) answers `listed` (default none).
 */
export function fakeTwilioCalls(
  record?: (req: { url: string; body: string; method?: string }) => void,
  fetchStatus = "completed",
  listed: Array<{ sid: string; status: string; createdAt?: Date }> = [],
): Fetch {
  return async (url, init) => {
    record?.({ url, body: init?.body ?? "", ...(init?.method === "GET" ? { method: "GET" } : {}) });
    if (init?.method === "GET" && url.includes("/Calls.json")) {
      const calls = listed.map(({ createdAt, ...c }) => {
        const at = (createdAt ?? new Date()).toUTCString();
        return { ...c, duration: c.status === "completed" ? "0" : null, answered_by: null, date_created: at, start_time: at };
      });
      return { ok: true, status: 200, text: async () => JSON.stringify({ calls, page: 0, page_size: 20 }) };
    }
    if (init?.method === "GET") {
      const sid = decodeURIComponent(url.split("/Calls/")[1]?.replace(/\.json$/, "") ?? "");
      return { ok: true, status: 200, text: async () => JSON.stringify({ sid, status: fetchStatus, duration: fetchStatus === "completed" ? "0" : null, answered_by: null }) };
    }
    const sid = `CA${randomBytes(16).toString("hex")}`;
    return { ok: true, status: 201, text: async () => JSON.stringify({ sid, status: "queued" }) };
  };
}
