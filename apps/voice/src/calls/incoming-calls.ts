// A call comes in (PLAN.md §2B "Voice call flow"; review log #74, step 3). Ported from ai-agent-platform (commit
// 00bfc6a) apps/api/src/modules/voice: incoming-call.service.ts (parse the webhook, find who the dialled number belongs
// to, refuse a call from the number itself, save the call, answer with the stream), call-routing.service.ts (the
// lookup, cached 30 s), exotel-incoming-call.controller.ts (normalizeExotelInbound) and twilio-webhook.guard.ts /
// exotel-webhook.guard.ts (signatures, see signatures.ts).
// Changed for the salon CRM: the salon comes from `app_tenant_by_phone_number` and everything else is read inside
// that salon (RLS), as PLAN.md §4 says; the stream URL carries a one-time token for this call (stream-tokens.ts), so
// the media stream knows the salon and call; the agent's audit, usage, analytics and customer-timeline side effects
// come with the calls pages and the post-call pipeline (Phase 13), and calls the AI makes (outbound) with Phase 13's
// outbound reasons, so this answers inbound calls only. Inbound modes (after hours, overflow, no answer) are Phase 13
// too: a number set to forward only is not answered by the AI. A suspended, cancelled or deleted salon isn't answered
// either (the statuses the API's public pages are served in, PublicService's OPEN).
// The dashboard's browser test call (review log #74, step 6; ours, the agent has none) starts the same way: the API
// saves the call (provider `browser`) and signs a short-lived ticket for it (@salon/server-kit browser-test-token.ts);
// `browserSession` checks that ticket and the call, and `begin` is the phone calls' own (in progress, the AI, the end).
import { type OutboundReason, type PrismaClient, pgErrorCode, PG, planUsage, tenantByPhoneNumber, type Tx, withTenant } from "@salon/db";
import { type CallSegment, OUTBOUND_RETRY_AFTER_MS } from "@salon/shared";
import { verifyTwilioSignature } from "@salon/channels";
import { readBrowserTestTicket } from "@salon/server-kit";
import type { CallLeg } from "../realtime/call";
import type { CallProvider, MediaProvider, StreamCall, StreamSession } from "../telephony/media-streams";
import type { VoiceMessageJob } from "@salon/shared";
import { connectStreamTwiml, dialForwardTwiml, exotelStreamUrl, hangupTwiml, twilioStreamUrl, unavailableTwiml } from "../telephony/twiml";
import { salonOpenNow } from "./salon-hours";
import type { VoiceJobs } from "./voice-jobs";
import { normalizeE164 } from "./e164";
import { exotelSignatureHeader, exotelSignatureValid, type Params } from "./signatures";
import type { StreamTokens } from "./stream-tokens";
import { type TwilioCreds, TwilioAccounts } from "./twilio-accounts";

/** The salon's AI receptionist, as set on the AI Agent page. */
export interface CallAgent {
  id: string;
  name: string;
  voice: string | null;
  language: string;
  persona: string | null;
  greeting: string | null;
  enabledTools: string[];
  transferNumber: string | null;
  vadConfig: unknown;
}

/** Everything a call needs to start the AI once the phone's audio is connected. */
export interface CallContext {
  tenantId: string;
  callId: string;
  /** "browser": the dashboard's test call (no phone: the caller and the number are "browser", and it can't be put through). */
  provider: CallProvider;
  callerE164: string;
  calledE164: string;
  /** The provider's id for the call (Twilio's CallSid), to change what the call does (transfer). */
  providerCallSid: string | null;
  agent: CallAgent;
  /** Saves how the call ended (once; later calls do nothing), then hands the call to the post-call pipeline. */
  finish(reason: string): Promise<void>;
  /** A finished turn of the caller or the AI, kept for the post-call pipeline (Phase 13). */
  transcript?(t: { speaker: "caller" | "agent"; text: string; at: Date }): void;
  /**
   * Phase 18A, Twilio calls: the account the call is on (its number's: the salon's own Twilio, or the platform's), to
   * put it through (transfer); null when that account isn't there (no transfer). Absent for the other providers.
   */
  twilioAccount?: TwilioCreds | null;
  /** A call the AI places (Phase 13): why, for the outbound prompt. */
  outbound?: { id: string; reason: OutboundReason; clientId: string; refType: string | null; refId: string | null } | null;
}

/** Starts the AI receptionist on a connected call. */
export type CallStarter = (ctx: CallContext, leg: CallLeg) => Promise<StreamCall>;

export class BadWebhookError extends Error {}

/** Twilio's <Dial> action callback (Phase 13). */
export const DIAL_RESULT_PATH = "/api/v1/twilio/dial-result";
/** A missed call's AI callback waits this long (PLAN.md §9 voice.missed_call: "an AI callback after 5 min"). */
export const MISSED_CALLBACK_DELAY_MS = 5 * 60_000;
/** What a caller hears when nobody (and no AI) could take the call. */
/** At most this many turns of a call are kept for the post-call pipeline. */
const MAX_SEGMENTS = 500;
export const MISSED_MESSAGE = "Sorry we missed your call. We will get back to you shortly.";
/**
 * What a call the AI places says to an answering machine: the agent's outbound-call.service.ts handleVoicemail message
 * (its "LEAVE_MESSAGE" mode, through twilio-outbound-call.provider.ts leaveVoicemailOrHangUp), verbatim.
 */
export const VOICEMAIL_MESSAGE = "Hi, this is a quick follow-up. Please call us back when you have a moment. Thank you.";

/** The agent's isMachineAnswer (outbound-call.types.ts): Twilio's AnsweredBy machine_start / machine_end_* (and fax). */
export function isMachineAnswer(answeredBy?: string | null): boolean {
  const a = answeredBy?.toLowerCase().trim() ?? "";
  return a.startsWith("machine") || a === "fax";
}

/**
 * A caller who withheld their number (review item 11). Twilio's TwiML reference (twilio.com/docs/voice/twiml, the
 * From parameter, read 2026-12-08) says a withheld or unavailable caller ID may come as a string containing words such
 * as "anonymous" or "unknown"; anything that is not an E.164 number is treated so. Carriers are also known to send
 * these numbers for withheld callers: +266696687 (ANONYMOUS), +7378742833 (RESTRICTED), +2562533 (BLOCKED) and
 * +8656696 (UNKNOWN) — to be confirmed: not found in Twilio's documentation.
 */
export const WITHHELD_CALLER_IDS = ["+266696687", "+7378742833", "+2562533", "+8656696"] as const;
export function isWithheldCaller(from: string | null | undefined): boolean {
  const f = (from ?? "").trim();
  if (!/^\+[1-9]\d{4,14}$/.test(f)) return true;
  return (WITHHELD_CALLER_IDS as readonly string[]).includes(f);
}

/** A client in a household with other (live) members shares the phone (review log #3): calls aren't put on their file. */
export async function onSharedPhone(tx: Tx, tenantId: string, client: { householdId: string | null }): Promise<boolean> {
  if (!client.householdId) return false;
  return (await tx.client.count({ where: { tenantId, householdId: client.householdId, deletedAt: null } })) > 1;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** One form field, trimmed (the first when repeated). */
const paramOf = (body: Params, k: string) => {
  const v = body[k];
  return (Array.isArray(v) ? v[0] : v)?.trim() ?? "";
};

/** A salon that takes calls: the statuses the API serves its public pages in (PublicService's OPEN), not deleted. */
const OPEN = ["trial", "active", "past_due", "read_only"];
async function salonOpen(tx: Tx, tenantId: string): Promise<boolean> {
  const t = await tx.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: { status: true } });
  return Boolean(t && OPEN.includes(t.status));
}

/**
 * Phase 16 review (item 12): the AI answers only for a salon in good standing (trial, active, past due in its grace):
 * a read-only salon's calls take its no-AI path (its phone, or voicemail / "unable to take your call"), as with the AI off.
 */
const AI_SERVES = ["trial", "active", "past_due"];
export async function aiServes(tx: Tx, tenantId: string): Promise<boolean> {
  const t = await tx.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: { status: true } });
  return Boolean(t && AI_SERVES.includes(t.status)) && (await aiMinutesLeft(tx, tenantId));
}

/** Phase 16: does the salon's plan have AI call minutes left this month (SQL app_plan_usage, as the API counts them)? */
export async function aiMinutesLeft(tx: Tx, tenantId: string): Promise<boolean> {
  const m = (await planUsage(tx, tenantId)).find((u) => u.metric === "aiMinutes");
  return !m || m.hardLimit === null || m.used < m.hardLimit;
}

export interface IncomingCallsDeps {
  prisma: PrismaClient;
  tokens: StreamTokens;
  publicBaseUrl: string;
  /** The platform's Twilio Auth Token: checks the webhooks of the numbers on the platform's account. */
  twilioAuthToken: string;
  /** Phase 18A: the platform's Twilio Account SID (with the token: puts the platform's calls through). */
  twilioAccountSid?: string;
  /** Phase 18A: ENCRYPTION_KEY, to read a salon's own Twilio account (twilio-accounts.ts). */
  encryptionKey?: string;
  /** Phase 18A: whose Twilio account a number or call is on; made from the above when not given. */
  accounts?: TwilioAccounts;
  exotelSecret: string;
  /** Without one (until the receptionist is wired up), calls are answered "unable to take your call". */
  starter?: CallStarter;
  /** The secret shared with the API (VOICE_INTERNAL_TOKEN): it signs browser test call tickets. Without it, none get in. */
  internalToken?: string;
  now?: () => Date;
  routingCacheTtlMs?: number;
  /** Phase 13: the post-call pipeline and messages about calls (voice-jobs.ts). Without it, nothing is handed on. */
  jobs?: VoiceJobs;
}

interface Inbound {
  callSid: string;
  from: string;
  to: string;
  direction?: string;
}

/** The agent's normalizeExotelInbound and parseWebhook, together. */
export function parseIncoming(provider: MediaProvider, body: Params): Inbound {
  const value = (...keys: string[]) => {
    for (const k of keys) {
      const v = body[k];
      const s = Array.isArray(v) ? v[0] : v;
      if (typeof s === "string" && s.trim()) return s.trim();
    }
    return undefined;
  };
  const callSid = provider === "exotel" ? value("CallSid", "call_sid", "Sid", "sid") : value("CallSid");
  const from = provider === "exotel" ? value("CallFrom", "From", "from", "Caller") : value("From");
  const to = provider === "exotel" ? value("CallTo", "To", "to", "Called", "DialWhomNumber") : value("To");
  if (!callSid) throw new BadWebhookError("CallSid is required.");
  if (!from) throw new BadWebhookError("From is required.");
  if (!to) throw new BadWebhookError("To is required.");
  return { callSid, from, to, direction: value("Direction", "direction") };
}

export class IncomingCalls {
  private readonly cache = new Map<string, { tenantId: string | null; ownAccount: boolean; expiresAt: number }>();
  private readonly now: () => Date;
  /** Phase 18A: whose Twilio account a number or call is on, and its keys. */
  readonly accounts: TwilioAccounts;

  constructor(private readonly d: IncomingCallsDeps) {
    this.now = d.now ?? (() => new Date());
    this.accounts =
      d.accounts ??
      new TwilioAccounts({ prisma: d.prisma, encryptionKey: d.encryptionKey, platform: { accountSid: d.twilioAccountSid ?? "", authToken: d.twilioAuthToken }, ttlMs: d.routingCacheTtlMs });
  }

  /** The URL the provider calls when the number rings (and signs). */
  webhookUrl(provider: MediaProvider): string {
    return `${this.d.publicBaseUrl.replace(/\/$/, "")}/api/v1/${provider}/incoming`;
  }

  get exotelSecret(): string {
    return this.d.exotelSecret;
  }

  /**
   * Is this webhook really from the provider? Twilio (Phase 18A): signed with the Auth Token of the account the called
   * number is on, found from `To` first (the routing lookup, cached): a number of the salon's own Twilio account is
   * checked with the salon's token, any other (or an unknown number) with the platform's, as before. Nothing else is
   * read or done before the signature is good.
   */
  async verify(provider: MediaProvider, req: { params: Params; rawBody?: Buffer | string; headers: Record<string, string | string[] | undefined> }): Promise<boolean> {
    if (provider === "twilio") {
      const sig = req.headers["x-twilio-signature"];
      const to = req.params.To;
      const called = normalizeE164((Array.isArray(to) ? to[0] : to)?.trim() ?? "", "US");
      const owner = called ? await this.route(called) : null;
      return this.twilioSigned(owner?.ownAccount ? owner.tenantId : null, this.webhookUrl("twilio"), req.params, Array.isArray(sig) ? sig[0] : sig);
    }
    return exotelSignatureValid(this.d.exotelSecret, { url: this.webhookUrl("exotel"), params: req.params, rawBody: req.rawBody, signature: exotelSignatureHeader(req.headers) });
  }

  /**
   * A Twilio signature with the right account's token: the salon's own (`ownTenant`) or, when null, the platform's. A
   * salon's kept token that doesn't match is read again once (the salon may just have replaced it) before refusing.
   */
  private async twilioSigned(ownTenant: string | null, url: string, params: Params, signature: string | undefined): Promise<boolean> {
    if (!ownTenant) return Boolean(this.accounts.platformToken) && verifyTwilioSignature(this.accounts.platformToken, url, params, signature);
    if (!signature) return false;
    const kept = await this.accounts.salon(ownTenant);
    if (kept && verifyTwilioSignature(kept.authToken, url, params, signature)) return true;
    const fresh = await this.accounts.salon(ownTenant, { refresh: true });
    return Boolean(fresh && fresh.authToken !== kept?.authToken && verifyTwilioSignature(fresh.authToken, url, params, signature));
  }

  /** Phase 18A: the salon whose own Twilio account a call is on (its number's), or null for the platform's account. */
  private async callOnOwnAccount(tenantId: string, callId: string): Promise<string | null> {
    if (!UUID.test(tenantId) || !UUID.test(callId)) return null;
    // Kept on the call when it was made (Phase 18 review): its number may have been removed since.
    const c = await withTenant(this.d.prisma, tenantId, (tx) => tx.call.findFirst({ where: { id: callId }, select: { ownAccount: true } }));
    return c?.ownAccount ? tenantId : null;
  }

  /** Phase 18A: the account a Twilio call is on (to put it through), or null. */
  private async twilioAccountOf(tenantId: string, callId: string): Promise<TwilioCreds | null> {
    const own = await this.callOnOwnAccount(tenantId, callId);
    return own ? this.accounts.salon(own) : this.accounts.platform;
  }

  /** What to tell the provider: stream the call to us, ring the salon first, or sorry and hang up. */
  async answer(provider: MediaProvider, body: Params): Promise<string> {
    const input = parseIncoming(provider, body);
    if (input.direction?.toLowerCase().startsWith("outbound")) return unavailableTwiml();
    const country = provider === "exotel" ? "IN" : "US";
    const called = normalizeE164(input.to, country);
    const caller = normalizeE164(input.from, country) ?? input.from;
    if (!called) return unavailableTwiml();
    const tenantId = (await this.route(called))?.tenantId;
    if (!tenantId) return unavailableTwiml();

    const plan = await withTenant(this.d.prisma, tenantId, async (tx) => {
      if (!(await salonOpen(tx, tenantId))) return null;
      const number = await tx.phoneNumber.findFirst({ where: { e164: called, deletedAt: null }, include: { agent: true } });
      if (!number || number.status !== "active" || number.provider !== provider) return null;
      // A call from the number itself, or from another of the salon's own numbers, is a forwarding loop.
      if (caller === called || (await tx.phoneNumber.count({ where: { e164: caller, deletedAt: null } })) > 0) return null;
      const agent = number.agent && !number.agent.deletedAt ? number.agent : null;
      // Phase 16: the AI answers only while the plan has AI call minutes left this month (else the salon's phone, or
      // "unable to take your call").
      const how = await this.routeFor(tx, tenantId, provider, number, Boolean(agent) && (await aiServes(tx, tenantId)), caller, called);
      if (!how) return null;
      const existing = await tx.call.findUnique({ where: { providerCallSid: input.callSid } });
      // The provider asking again about a call we already answered (a retry): the same call, a fresh stream URL (or the
      // same ringing of the salon).
      if (existing) return existing.status === "ringing" && existing.toE164 === called && !existing.answeredAt ? { callId: existing.id, how } : null;
      // The caller as this salon's client (a number is one client's, clients_tenant_phone_uq), so the call shows on
      // their timeline. On a family's shared phone (the owner's household has others) nobody: we can't tell who rang,
      // so the call is no one's (review item 5); the AI asks who it is for (review log #3).
      const found = caller.startsWith("+") ? await tx.client.findFirst({ where: { tenantId, phoneE164: caller, deletedAt: null }, select: { id: true, householdId: true } }) : null;
      const owner = found && !(await onSharedPhone(tx, tenantId, found)) ? found : null;
      const call = await tx.call.create({
        data: {
          tenantId,
          agentId: agent?.id ?? null,
          phoneNumberId: number.id,
          // Whose Twilio account it is on, for its callbacks and transfers (even if the number is removed meanwhile).
          ownAccount: number.ownAccount,
          direction: "inbound",
          fromE164: caller,
          toE164: called,
          clientId: owner?.id ?? null,
          provider,
          providerCallSid: input.callSid,
          status: "ringing",
          startedAt: this.now(),
        },
      });
      return { callId: call.id, how };
    }).catch((err: unknown) => {
      // The same CallSid already on another salon's call: never answer for it.
      if (pgErrorCode(err) === PG.uniqueViolation) return null;
      throw err;
    });
    if (!plan) return unavailableTwiml();
    if (plan.how.kind === "dial") return dialForwardTwiml(plan.how.to, this.dialResultUrl(tenantId, plan.callId));
    return this.streamTwiml(provider, tenantId, plan.callId);
  }

  private async streamTwiml(provider: MediaProvider, tenantId: string, callId: string): Promise<string> {
    const token = await this.d.tokens.issue({ tenantId, callId, provider });
    return connectStreamTwiml(provider === "twilio" ? twilioStreamUrl(this.d.publicBaseUrl, token) : exotelStreamUrl(this.d.publicBaseUrl, token, this.d.exotelSecret));
  }

  /**
   * The number's mode (Phase 13, PLAN.md §2O "Answers 24/7, or only after hours / when busy / on no answer"):
   * ai_always: the AI. forward_only: the salon's phone (forward_to), never the AI. after_hours: the AI outside the
   * salon's hours and on closures (salon-hours.ts), else the salon's phone. overflow / no_answer: the salon's phone
   * first, the AI when it is busy, isn't answered or fails (dialResult). A mode that rings the salon without a
   * forward_to is answered by the AI. Exotel: only ai_always for now (Exotel later); its other modes are refused politely.
   */
  private async routeFor(
    tx: Tx,
    tenantId: string,
    provider: MediaProvider,
    number: { mode: string; forwardTo: string | null },
    hasAgent: boolean,
    caller: string,
    called: string,
  ): Promise<{ kind: "ai" } | { kind: "dial"; to: string } | null> {
    const ai = Boolean(this.d.starter) && hasAgent;
    if (number.mode === "ai_always") return ai ? { kind: "ai" } : null;
    if (provider !== "twilio") return null;
    const fwd = number.forwardTo ? normalizeE164(number.forwardTo, "US") : null;
    // Review item 7: forwarding to the number called, or to another of this salon's own numbers, would ring us again (a
    // loop): the forward is dropped. A forward-only number then can't be answered; the other modes go to the AI. Another
    // salon's number is not a loop (that salon answers its own call).
    const loop = Boolean(fwd && (fwd === called || (await tx.phoneNumber.count({ where: { tenantId, e164: fwd, deletedAt: null } })) > 0));
    const to = fwd && !loop && fwd !== caller ? fwd : null;
    if (number.mode === "forward_only") return to ? { kind: "dial", to } : null;
    if (number.mode === "after_hours" && !(await salonOpenNow(tx, tenantId, this.now()))) return ai ? { kind: "ai" } : null;
    if (to) return { kind: "dial", to };
    return ai ? { kind: "ai" } : null;
  }

  /** Where Twilio tells us how ringing the salon went: the call and its salon in the (signed) URL. */
  dialResultUrl(tenantId: string, callId: string): string {
    return `${this.d.publicBaseUrl.replace(/\/$/, "")}${DIAL_RESULT_PATH}?tenant=${tenantId}&call=${callId}`;
  }

  /**
   * Is this Twilio callback signed over the URL it was sent to (our public address + the path and query)? Phase 18A:
   * with the token of the account the call named in the URL is on (`call`: its salon and id): the salon's own for a
   * call on one of its own numbers, else the platform's (also for a call that isn't there).
   */
  async verifyTwilioAt(pathAndQuery: string, params: Params, signature: string | string[] | undefined, call?: { tenantId: string; callId: string }): Promise<boolean> {
    const sig = Array.isArray(signature) ? signature[0] : signature;
    const own = call ? await this.callOnOwnAccount(call.tenantId, call.callId) : null;
    return this.twilioSigned(own, `${this.d.publicBaseUrl.replace(/\/$/, "")}${pathAndQuery}`, params, sig);
  }

  /**
   * Ringing the salon ended (Twilio's <Dial> action). Answered: the call is saved as taken by the salon. Busy, not
   * answered or failed: on an overflow / no-answer number the AI takes the call; otherwise it is a missed call: the
   * caller hears we'll get back to them, a known client gets an AI callback in 5 minutes (PLAN.md §9 voice.missed_call;
   * not on a forward-only number, which the salon keeps away from the AI) and a WhatsApp "sorry we missed you" (once
   * per call; known clients only, never a withheld number: see missed). A callback for another call, or one that comes again after it was handled, just hangs up.
   */
  async dialResult(tenantId: string, callId: string, body: Params): Promise<string> {
    const value = (k: string) => {
      const v = body[k];
      return (Array.isArray(v) ? v[0] : v)?.trim() ?? "";
    };
    const status = value("DialCallStatus").toLowerCase();
    const callSid = value("CallSid");
    if (!UUID.test(tenantId) || !UUID.test(callId)) return hangupTwiml();
    const out = await withTenant(this.d.prisma, tenantId, async (tx) => {
      const c = await tx.call.findFirst({ where: { id: callId, provider: "twilio", direction: "inbound" }, include: { agent: true, phoneNumber: true } });
      if (!c || !callSid || c.providerCallSid !== callSid || c.status !== "ringing") return { xml: hangupTwiml() };
      const now = this.now();
      if (status === "completed" || status === "answered") {
        const duration = Number.parseInt(value("DialCallDuration"), 10);
        await tx.call.updateMany({
          where: { id: callId, status: "ringing" },
          data: { status: "completed", answeredBy: "salon", answeredAt: now, endedAt: now, endReason: "forwarded", durationS: Number.isFinite(duration) ? duration : null },
        });
        return { xml: hangupTwiml() };
      }
      const mode = c.phoneNumber?.mode;
      const aiTakes = (mode === "overflow" || mode === "no_answer") && status !== "canceled" && Boolean(this.d.starter) && Boolean(c.agent && !c.agent.deletedAt) && (await salonOpen(tx, tenantId)) && (await aiServes(tx, tenantId));
      if (aiTakes) return { ai: true as const };
      const callStatus = status === "busy" ? "busy" : status === "failed" ? "failed" : "no_answer";
      const won = await tx.call.updateMany({ where: { id: callId, status: "ringing" }, data: { status: callStatus, endReason: `missed: ${status || "unknown"}`, endedAt: now } });
      if (won.count !== 1) return { xml: hangupTwiml() };
      const message = await this.missed(tx, tenantId, c, mode === "forward_only");
      return { xml: unavailableTwiml(MISSED_MESSAGE), message };
    });
    if ("ai" in out) return this.streamTwiml("twilio", tenantId, callId);
    if (out.message) await this.d.jobs?.message(out.message);
    return out.xml;
  }

  /**
   * A missed call: the AI callback for a known client (5 minutes on), and the message to send. Review items 6 and 11:
   * nothing for a withheld number; only a known client of the salon gets either (a stranger gets nothing); a client
   * gets one callback at a time (none queued while another is pending or dialing). The message's own limits (once
   * per number per 30 minutes, 50 an hour per salon) are kept where it is logged (the API's EventsService.callMessage).
   */
  private async missed(tx: Tx, tenantId: string, c: { id: string; fromE164: string; clientId: string | null }, forwardOnly: boolean): Promise<VoiceMessageJob | null> {
    if (isWithheldCaller(c.fromE164)) return null;
    const clientId =
      c.clientId ?? (await tx.client.findFirst({ where: { tenantId, phoneE164: c.fromE164, deletedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true } }))?.id ?? null;
    if (!clientId) return null;
    const dedupeKey = `missed_call:${c.id}`;
    if (!forwardOnly) {
      // One at a time per client: two missed calls in a row are one callback (the lock keeps two at once to one).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`voice.missed:${tenantId}:${clientId}`}, 0))`;
      const open = await tx.outboundCall.count({ where: { tenantId, clientId, reason: "MISSED_CALL_CALLBACK", deletedAt: null, status: { in: ["pending", "dialing"] } } });
      if (open === 0)
        await tx.outboundCall.createMany({
          data: [{ tenantId, clientId, reason: "MISSED_CALL_CALLBACK", source: "missed_call", dedupeKey, refType: "call", refId: c.id, scheduledAt: new Date(this.now().getTime() + MISSED_CALLBACK_DELAY_MS) }],
          skipDuplicates: true,
        });
    }
    return { tenantId, kind: "missed_call", phone: c.fromE164, clientId, callId: c.id, dedupeKey };
  }

  /**
   * A call the AI placed was answered (Twilio requests the call's `Url`; with synchronous machine detection it carries
   * AnsweredBy: human, machine_start, machine_end_beep / _silence / _other, fax or unknown, per Twilio's Answering
   * Machine Detection reference, twilio.com/docs/voice/answering-machine-detection, read 2026-12-08). A person (or
   * "unknown", as the agent treats anything not machine): the AI starts on the media stream with the call's outbound
   * prompt. A machine: the agent's voicemail message, the call saved as voicemail, the outbound call done (outcome
   * voicemail, no retry) and a WhatsApp follow-up queued, once (the outbound row's conditional update, the job id and
   * the notification log's dedupe key `call_voicemail:<outbound id>`). Another call's, a repeated or a stale request
   * (the outbound call was cancelled or already ended) just hangs up.
   */
  async outboundAnswer(tenantId: string, callId: string, body: Params): Promise<string> {
    const value = (k: string) => {
      const v = body[k];
      return (Array.isArray(v) ? v[0] : v)?.trim() ?? "";
    };
    const callSid = value("CallSid");
    const answeredBy = value("AnsweredBy").toLowerCase();
    if (!UUID.test(tenantId) || !UUID.test(callId) || !callSid) return hangupTwiml();
    const out = await withTenant(this.d.prisma, tenantId, async (tx) => {
      const c = await this.outboundCallRow(tx, callId, callSid);
      if (!c) return null;
      const o = c.outboundCalls[0]!;
      const now = this.now();
      if (isMachineAnswer(answeredBy)) {
        // Only from dialing, as a person's answer (review item 15): a late machine answer after a person picked up does nothing.
        const won = await tx.outboundCall.updateMany({ where: { id: o.id, status: "dialing" }, data: { status: "completed", outcome: "voicemail", statusReason: `voicemail: ${answeredBy}` } });
        if (won.count !== 1) return null;
        await tx.call.updateMany({ where: { id: callId, status: "ringing" }, data: { status: "voicemail", answeredBy: "machine", answeredAt: now, endReason: `voicemail: ${answeredBy}` } });
        const message: VoiceMessageJob = { tenantId, kind: "call_voicemail", phone: c.toE164, clientId: o.clientId, callId, dedupeKey: `call_voicemail:${o.id}` };
        return { xml: unavailableTwiml(VOICEMAIL_MESSAGE), message };
      }
      // Phase 13 review item 4: the AI can't take it (no receptionist here, its agent deleted, or the salon no longer
      // takes calls): the outbound call failed, with why, before we hang up, so it never counts as answered.
      const cannot = !this.d.starter
        ? "The AI couldn't take the call (no receptionist)"
        : !c.agent || c.agent.deletedAt
          ? "The AI agent was deleted"
          : !(await salonOpen(tx, tenantId))
            ? "The salon doesn't take calls now"
            : null;
      if (cannot) {
        await tx.outboundCall.updateMany({ where: { id: o.id, status: "dialing" }, data: { status: "failed", statusReason: cannot } });
        return null;
      }
      const won = await tx.outboundCall.updateMany({ where: { id: o.id, status: "dialing" }, data: { status: "in_progress" } });
      return won.count === 1 ? { stream: true as const } : null;
    });
    if (!out) return hangupTwiml();
    if ("stream" in out) return this.streamTwiml("twilio", tenantId, callId);
    await this.d.jobs?.message(out.message);
    return out.xml;
  }

  /**
   * Twilio's status callback for a call the AI placed (StatusCallbackEvent initiated ringing answered completed; it
   * carries CallSid, CallStatus: queued, ringing, in-progress, completed, busy, failed, no-answer or canceled, and
   * CallDuration once the call ended; twilio.com/docs/voice/api/call-resource, read 2026-12-08). The agent's
   * handleStatusCallback / mapProviderStatus, on our rows: busy or no-answer is tried again 2 hours on while attempts
   * remain (PLAN.md §9 voice.dial "+2h, max 3"), then failed; failed / canceled is failed; completed ends the call
   * (the outbound call is done; its outcome comes from the post-call summary). Every change is a conditional update
   * from the state it leaves, so a repeated or late callback changes nothing. Another salon's or another call's
   * callback (the tenant, call and CallSid must all match) is ignored.
   */
  async outboundStatus(tenantId: string, callId: string, body: Params): Promise<void> {
    const value = (k: string) => {
      const v = body[k];
      return (Array.isArray(v) ? v[0] : v)?.trim() ?? "";
    };
    const callSid = value("CallSid");
    const status = value("CallStatus").toLowerCase();
    const duration = Number.parseInt(value("CallDuration"), 10);
    if (!UUID.test(tenantId) || !UUID.test(callId) || !callSid) return;
    await withTenant(this.d.prisma, tenantId, async (tx) => {
      const c = await this.outboundCallRow(tx, callId, callSid);
      if (!c) return;
      const o = c.outboundCalls[0]!;
      const now = this.now();
      const durationS = Number.isFinite(duration) ? duration : null;
      if (status === "completed") {
        // The stream's own end (finish) normally saved the call; one never streamed (voicemail, or hung up at once) ends here.
        await tx.call.updateMany({ where: { id: callId, status: { in: ["ringing", "voicemail"] }, endedAt: null }, data: { ...(c.status === "ringing" ? { status: "completed", endReason: "completed" } : {}), endedAt: now, durationS } });
        await tx.outboundCall.updateMany({ where: { id: o.id, status: { in: ["dialing", "in_progress"] } }, data: { status: "completed" } });
        return;
      }
      if (status === "busy" || status === "no-answer") {
        const ended = await tx.call.updateMany({ where: { id: callId, status: "ringing" }, data: { status: status === "busy" ? "busy" : "no_answer", endReason: status, endedAt: now } });
        if (ended.count !== 1) return;
        const retry = o.attempts < o.maxAttempts;
        await tx.outboundCall.updateMany({
          where: { id: o.id, status: "dialing" },
          data: retry ? { status: "pending", scheduledAt: new Date(now.getTime() + OUTBOUND_RETRY_AFTER_MS), statusReason: status, claimedAt: null } : { status: "failed", statusReason: `${status} (attempt ${o.attempts} of ${o.maxAttempts})` },
        });
        return;
      }
      if (status === "failed" || status === "canceled") {
        await tx.call.updateMany({ where: { id: callId, status: { in: ["ringing", "in_progress"] } }, data: { status: status === "failed" ? "failed" : "cancelled", endReason: status, endedAt: now } });
        await tx.outboundCall.updateMany({ where: { id: o.id, status: { in: ["dialing", "in_progress"] } }, data: { status: "failed", statusReason: status } });
      }
      // queued, initiated, ringing, in-progress: nothing to save (the answer itself comes through outboundAnswer).
    });
  }

  /**
   * Phase 18A: the owner's test call (the API's POST /channels/voice/test-call) was answered: the AI receptionist
   * starts on a media stream as on any call. It has no outbound row (it rings the owner, not a client), so the AI
   * answers as it would a caller. Another salon's, another call's, a stale or a repeated request just hangs up.
   */
  async testCallAnswer(tenantId: string, callId: string, body: Params): Promise<string> {
    const callSid = paramOf(body, "CallSid");
    if (!UUID.test(tenantId) || !UUID.test(callId) || !callSid || !this.d.starter) return hangupTwiml();
    const ok = await withTenant(this.d.prisma, tenantId, async (tx) => {
      const c = await this.testCallRow(tx, callId, callSid);
      return Boolean(c && c.status === "ringing" && c.agent && !c.agent.deletedAt);
    });
    return ok ? this.streamTwiml("twilio", tenantId, callId) : hangupTwiml();
  }

  /** Phase 18A: Twilio's status callback for the owner's test call: a call never answered ends with how. */
  async testCallStatus(tenantId: string, callId: string, body: Params): Promise<void> {
    const callSid = paramOf(body, "CallSid");
    const status = paramOf(body, "CallStatus").toLowerCase();
    const duration = Number.parseInt(paramOf(body, "CallDuration"), 10);
    if (!UUID.test(tenantId) || !UUID.test(callId) || !callSid) return;
    await withTenant(this.d.prisma, tenantId, async (tx) => {
      if (!(await this.testCallRow(tx, callId, callSid))) return;
      const now = this.now();
      if (status === "completed")
        await tx.call.updateMany({ where: { id: callId, status: "ringing", endedAt: null }, data: { status: "completed", endReason: "completed", endedAt: now, durationS: Number.isFinite(duration) ? duration : null } });
      else if (status === "busy" || status === "no-answer" || status === "failed" || status === "canceled") {
        const to = status === "busy" ? "busy" : status === "no-answer" ? "no_answer" : status === "failed" ? "failed" : "cancelled";
        await tx.call.updateMany({ where: { id: callId, status: { in: ["ringing", "in_progress"] } }, data: { status: to, endReason: status, endedAt: now } });
      }
    });
  }

  /** The owner's test call, as Twilio names it: outbound, Twilio, ours (RLS), no outbound row, the same CallSid. */
  private async testCallRow(tx: Tx, callId: string, callSid: string) {
    const c = await tx.call.findFirst({ where: { id: callId, provider: "twilio", direction: "outbound", deletedAt: null, outboundCalls: { none: {} } }, include: { agent: true } });
    if (!c) return null;
    if (c.providerCallSid === callSid) return c;
    // Twilio may ask before the API saved the CallSid it was given (the request and the answer cross): take it then.
    if (c.providerCallSid === null) {
      const took = await tx.call.updateMany({ where: { id: callId, providerCallSid: null }, data: { providerCallSid: callSid } }).catch((err: unknown) => {
        if (pgErrorCode(err) === PG.uniqueViolation) return { count: 0 };
        throw err;
      });
      return took.count === 1 ? { ...c, providerCallSid: callSid } : null;
    }
    return null;
  }

  /** A call the AI placed, as Twilio names it: outbound, Twilio, ours (RLS), with its outbound row and the same CallSid. */
  private async outboundCallRow(tx: Tx, callId: string, callSid: string) {
    const c = await tx.call.findFirst({ where: { id: callId, provider: "twilio", direction: "outbound", deletedAt: null }, include: { agent: true, outboundCalls: { where: { deletedAt: null }, take: 1 } } });
    if (!c || !c.outboundCalls[0]) return null;
    if (c.providerCallSid === callSid) return c;
    // Twilio may ask before the worker saved the CallSid Twilio gave it (the request and the answer cross): take it then.
    if (c.providerCallSid === null) {
      const took = await tx.call.updateMany({ where: { id: callId, providerCallSid: null }, data: { providerCallSid: callSid } }).catch((err: unknown) => {
        if (pgErrorCode(err) === PG.uniqueViolation) return { count: 0 };
        throw err;
      });
      return took.count === 1 ? { ...c, providerCallSid: callSid } : null;
    }
    return null;
  }

  /** The media stream's side: the call a one-time token names, and how to start it. */
  async session(provider: MediaProvider, token: string): Promise<StreamSession | null> {
    const starter = this.d.starter;
    if (!starter) return null;
    const ticket = await this.d.tokens.peek(token);
    if (!ticket || ticket.provider !== provider) return null;
    const { tenantId, callId } = ticket;
    // Phase 18A: Twilio signs the stream with the token of the account the call is on (the salon's own, or the platform's).
    let secret = this.d.exotelSecret;
    if (provider === "twilio") {
      const own = await this.callOnOwnAccount(tenantId, callId);
      secret = own ? ((await this.accounts.salon(own))?.authToken ?? "") : this.accounts.platformToken;
    }
    if (!secret) return null;
    return {
      secret,
      begin: async (info, leg) => {
        // Signed and started: now the token is used up, so a second stream on it can't start the call again.
        if (!(await this.d.tokens.take(token))) throw new Error("This stream URL was already used.");
        // Twilio names the call it's streaming: it must be the one we answered.
        return this.begin(tenantId, callId, provider, (c) => provider !== "twilio" || c.providerCallSid === info.callSid, starter, leg);
      },
    };
  }

  /**
   * The browser test call's side: the call a signed ticket names (still ringing, a browser call of that salon, its
   * agent not deleted, the salon open), and how to start it. Null for an unknown, edited or expired ticket, another
   * salon's call, or a call already started or ended, so the WebSocket is refused before anything starts. The ticket is
   * used once: `begin` only starts a call that is still ringing, in one update.
   */
  async browserSession(token: string): Promise<StreamSession | null> {
    const starter = this.d.starter;
    const secret = this.d.internalToken ?? "";
    if (!secret || !starter) return null;
    const ticket = readBrowserTestTicket(secret, token, this.now().getTime());
    if (!ticket) return null;
    const { tenantId, callId } = ticket;
    // Read as the ticket's salon (RLS): another salon's call isn't there.
    const ringing = await withTenant(this.d.prisma, tenantId, async (tx) =>
      (await salonOpen(tx, tenantId))
        ? tx.call.findFirst({ where: { id: callId, provider: "browser", status: "ringing", deletedAt: null, agent: { is: { deletedAt: null } } }, select: { id: true } })
        : null,
    );
    if (!ringing) return null;
    return {
      secret: "",
      // The browser names the call the API gave it, as Twilio names its CallSid.
      begin: (info, leg) => this.begin(tenantId, callId, "browser", () => info.callSid === callId, starter, leg),
    };
  }

  /** Answered: the ringing call is now in progress, the AI starts on it, and its end is saved once. */
  private async begin(tenantId: string, callId: string, provider: CallProvider, matches: (c: { providerCallSid: string | null }) => boolean, starter: CallStarter, leg: CallLeg): Promise<StreamCall> {
    const call = await withTenant(this.d.prisma, tenantId, async (tx) => {
      const c = await tx.call.findFirst({ where: { id: callId, provider }, include: { agent: true, outboundCalls: { where: { deletedAt: null }, take: 1 } } });
      if (!c || !c.agent || c.agent.deletedAt || c.status !== "ringing" || !matches(c) || !(await salonOpen(tx, tenantId))) return null;
      // Only a call that is still ringing: of two streams racing for one call, one starts it.
      const won = await tx.call.updateMany({ where: { id: callId, status: "ringing" }, data: { status: "in_progress", answeredAt: this.now(), answeredBy: c.answeredBy ?? "ai" } });
      return won.count === 1 ? c : null;
    });
    if (!call?.agent) throw new Error("This stream isn't for a call that is ringing.");
    // Phase 18A: a Twilio call is put through with its own account's keys.
    const twilioAccount = provider === "twilio" ? await this.twilioAccountOf(tenantId, callId) : undefined;
    const startedMs = this.now().getTime();
    const segments: CallSegment[] = [];
    const transcript = (t: { speaker: "caller" | "agent"; text: string; at: Date }) => {
      // The realtime session gives each turn when it ends; its length isn't known, so a turn ends where it was heard.
      const at = Math.max(0, t.at.getTime() - startedMs);
      if (segments.length < MAX_SEGMENTS && t.text.trim()) segments.push({ speaker: t.speaker, text: t.text.trim().slice(0, 4000), startMs: segments.at(-1)?.endMs ?? 0, endMs: at });
    };
    let finished: Promise<void> | undefined;
    const finish = (reason: string) =>
      (finished ??= withTenant(this.d.prisma, tenantId, async (tx) => {
        const endedAt = this.now();
        const answeredAt = (await tx.call.findFirst({ where: { id: callId }, select: { answeredAt: true } }))?.answeredAt;
        await tx.call.update({
          where: { id: callId },
          data: {
            status: reason.startsWith("failed") || reason.startsWith("openai_closed") ? "failed" : "completed",
            endReason: reason.slice(0, 200),
            endedAt,
            durationS: answeredAt ? Math.max(0, Math.round((endedAt.getTime() - answeredAt.getTime()) / 1000)) : null,
          },
        });
      }).then(() => this.d.jobs?.postCall({ tenantId, callId, segments: [...segments] })));
    const a = call.agent;
    let running: StreamCall;
    try {
      running = await starter(
        {
          tenantId,
          callId,
          provider,
          callerE164: call.fromE164,
          calledE164: call.toE164,
          providerCallSid: call.providerCallSid,
          ...(provider === "twilio" ? { twilioAccount } : {}),
          agent: { id: a.id, name: a.name, voice: a.voice, language: a.language, persona: a.persona, greeting: a.greeting, enabledTools: a.enabledTools, transferNumber: a.transferNumber, vadConfig: a.vadConfig },
          finish,
          transcript,
          outbound: call.outboundCalls[0] ? { id: call.outboundCalls[0].id, reason: call.outboundCalls[0].reason, clientId: call.outboundCalls[0].clientId, refType: call.outboundCalls[0].refType, refId: call.outboundCalls[0].refId } : null,
        },
        leg,
      );
    } catch (err) {
      // The AI couldn't start (the salon's facts, the realtime connection): the call isn't left in progress.
      await finish(`failed: start: ${err instanceof Error ? err.message : String(err)}`).catch(() => undefined);
      throw err;
    }
    return {
      media: (payload) => running.media(payload),
      stop: async (reason) => {
        await running.stop(reason);
        await finish(reason);
      },
    };
  }

  /**
   * The agent's CallRoutingService.resolve: which salon a number belongs to, cached for 30 s. Phase 18A: and whether
   * it is in the salon's own Twilio account (whose token signs its webhooks), read inside that salon.
   */
  private async route(e164: string): Promise<{ tenantId: string; ownAccount: boolean } | null> {
    const hit = this.cache.get(e164);
    if (hit && hit.expiresAt > Date.now()) return hit.tenantId ? { tenantId: hit.tenantId, ownAccount: hit.ownAccount } : null;
    const tenantId = await tenantByPhoneNumber(this.d.prisma, e164);
    const ownAccount = tenantId
      ? Boolean((await withTenant(this.d.prisma, tenantId, (tx) => tx.phoneNumber.findFirst({ where: { e164, deletedAt: null }, select: { ownAccount: true } })))?.ownAccount)
      : false;
    this.cache.set(e164, { tenantId, ownAccount, expiresAt: Date.now() + (this.d.routingCacheTtlMs ?? 30_000) });
    if (this.cache.size > 10_000) this.cache.delete(this.cache.keys().next().value!);
    return tenantId ? { tenantId, ownAccount } : null;
  }
}
