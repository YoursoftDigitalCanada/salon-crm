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
import { type PrismaClient, pgErrorCode, PG, tenantByPhoneNumber, type Tx, withTenant } from "@salon/db";
import { verifyTwilioSignature } from "@salon/channels";
import { readBrowserTestTicket } from "@salon/server-kit";
import type { CallLeg } from "../realtime/call";
import type { CallProvider, MediaProvider, StreamCall, StreamSession } from "../telephony/media-streams";
import { connectStreamTwiml, exotelStreamUrl, twilioStreamUrl, unavailableTwiml } from "../telephony/twiml";
import { normalizeE164 } from "./e164";
import { exotelSignatureHeader, exotelSignatureValid, type Params } from "./signatures";
import type { StreamTokens } from "./stream-tokens";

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
  /** Saves how the call ended (once; later calls do nothing). */
  finish(reason: string): Promise<void>;
}

/** Starts the AI receptionist on a connected call. */
export type CallStarter = (ctx: CallContext, leg: CallLeg) => Promise<StreamCall>;

export class BadWebhookError extends Error {}

/** A salon that takes calls: the statuses the API serves its public pages in (PublicService's OPEN), not deleted. */
const OPEN = ["trial", "active", "past_due", "read_only"];
async function salonOpen(tx: Tx, tenantId: string): Promise<boolean> {
  const t = await tx.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: { status: true } });
  return Boolean(t && OPEN.includes(t.status));
}

export interface IncomingCallsDeps {
  prisma: PrismaClient;
  tokens: StreamTokens;
  publicBaseUrl: string;
  twilioAuthToken: string;
  exotelSecret: string;
  /** Without one (until the receptionist is wired up), calls are answered "unable to take your call". */
  starter?: CallStarter;
  /** The secret shared with the API (VOICE_INTERNAL_TOKEN): it signs browser test call tickets. Without it, none get in. */
  internalToken?: string;
  now?: () => Date;
  routingCacheTtlMs?: number;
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
  private readonly cache = new Map<string, { tenantId: string | null; expiresAt: number }>();
  private readonly now: () => Date;

  constructor(private readonly d: IncomingCallsDeps) {
    this.now = d.now ?? (() => new Date());
  }

  /** The URL the provider calls when the number rings (and signs). */
  webhookUrl(provider: MediaProvider): string {
    return `${this.d.publicBaseUrl.replace(/\/$/, "")}/api/v1/${provider}/incoming`;
  }

  get exotelSecret(): string {
    return this.d.exotelSecret;
  }

  /** Is this webhook really from the provider? */
  verify(provider: MediaProvider, req: { params: Params; rawBody?: Buffer | string; headers: Record<string, string | string[] | undefined> }): boolean {
    if (provider === "twilio") {
      const sig = req.headers["x-twilio-signature"];
      return Boolean(this.d.twilioAuthToken) && verifyTwilioSignature(this.d.twilioAuthToken, this.webhookUrl("twilio"), req.params, Array.isArray(sig) ? sig[0] : sig);
    }
    return exotelSignatureValid(this.d.exotelSecret, { url: this.webhookUrl("exotel"), params: req.params, rawBody: req.rawBody, signature: exotelSignatureHeader(req.headers) });
  }

  /** What to tell the provider: stream the call to us, or sorry and hang up. */
  async answer(provider: MediaProvider, body: Params): Promise<string> {
    const input = parseIncoming(provider, body);
    if (input.direction?.toLowerCase().startsWith("outbound")) return unavailableTwiml();
    const country = provider === "exotel" ? "IN" : "US";
    const called = normalizeE164(input.to, country);
    const caller = normalizeE164(input.from, country) ?? input.from;
    if (!called || !this.d.starter) return unavailableTwiml();
    const tenantId = await this.route(called);
    if (!tenantId) return unavailableTwiml();

    const callId = await withTenant(this.d.prisma, tenantId, async (tx) => {
      if (!(await salonOpen(tx, tenantId))) return null;
      const number = await tx.phoneNumber.findFirst({ where: { e164: called, deletedAt: null }, include: { agent: true } });
      if (!number || number.status !== "active" || number.provider !== provider || number.mode === "forward_only") return null;
      if (!number.agent || number.agent.deletedAt) return null;
      // A call from the number itself, or from another of the salon's own numbers, is a forwarding loop.
      if (caller === called || (await tx.phoneNumber.count({ where: { e164: caller, deletedAt: null } })) > 0) return null;
      const existing = await tx.call.findUnique({ where: { providerCallSid: input.callSid } });
      // The provider asking again about a call we already answered (a retry): the same call, a fresh stream URL.
      if (existing) return existing.status === "ringing" && existing.toE164 === called ? existing.id : null;
      const call = await tx.call.create({
        data: {
          tenantId,
          agentId: number.agent.id,
          phoneNumberId: number.id,
          direction: "inbound",
          fromE164: caller,
          toE164: called,
          provider,
          providerCallSid: input.callSid,
          status: "ringing",
          startedAt: this.now(),
        },
      });
      return call.id;
    }).catch((err: unknown) => {
      // The same CallSid already on another salon's call: never answer for it.
      if (pgErrorCode(err) === PG.uniqueViolation) return null;
      throw err;
    });
    if (!callId) return unavailableTwiml();

    const token = await this.d.tokens.issue({ tenantId, callId, provider });
    return connectStreamTwiml(provider === "twilio" ? twilioStreamUrl(this.d.publicBaseUrl, token) : exotelStreamUrl(this.d.publicBaseUrl, token, this.d.exotelSecret));
  }

  /** The media stream's side: the call a one-time token names, and how to start it. */
  async session(provider: MediaProvider, token: string): Promise<StreamSession | null> {
    const secret = provider === "twilio" ? this.d.twilioAuthToken : this.d.exotelSecret;
    const starter = this.d.starter;
    if (!secret || !starter) return null;
    const ticket = await this.d.tokens.peek(token);
    if (!ticket || ticket.provider !== provider) return null;
    const { tenantId, callId } = ticket;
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
      const c = await tx.call.findFirst({ where: { id: callId, provider }, include: { agent: true } });
      if (!c || !c.agent || c.agent.deletedAt || c.status !== "ringing" || !matches(c) || !(await salonOpen(tx, tenantId))) return null;
      // Only a call that is still ringing: of two streams racing for one call, one starts it.
      const won = await tx.call.updateMany({ where: { id: callId, status: "ringing" }, data: { status: "in_progress", answeredAt: this.now(), answeredBy: "ai" } });
      return won.count === 1 ? c : null;
    });
    if (!call?.agent) throw new Error("This stream isn't for a call that is ringing.");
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
      }));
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
          agent: { id: a.id, name: a.name, voice: a.voice, language: a.language, persona: a.persona, greeting: a.greeting, enabledTools: a.enabledTools, transferNumber: a.transferNumber, vadConfig: a.vadConfig },
          finish,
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

  /** The agent's CallRoutingService.resolve: which salon a number belongs to, cached for 30 s. */
  private async route(e164: string): Promise<string | null> {
    const hit = this.cache.get(e164);
    if (hit && hit.expiresAt > Date.now()) return hit.tenantId;
    const tenantId = await tenantByPhoneNumber(this.d.prisma, e164);
    this.cache.set(e164, { tenantId, expiresAt: Date.now() + (this.d.routingCacheTtlMs ?? 30_000) });
    return tenantId;
  }
}
