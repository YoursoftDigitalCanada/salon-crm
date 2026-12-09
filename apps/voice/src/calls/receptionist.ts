// Starts the salon's AI receptionist on a connected call (PLAN.md §2O; review log #74, steps 2–4; #75). Ported from
// ai-agent-platform (commit 00bfc6a) realtime.gateway.ts `initialize` and realtime-agent-context.service.ts (`load`,
// `mapRealtimeVoice`): read the call's business and caller, build the prompt (prompt.ts), give the model the tools,
// open the realtime session and greet. Changed for the salon CRM: the business is the salon (read inside it, RLS),
// the caller is looked up as this salon's client by caller ID, the tools run in the API (remote-tools.ts), and the
// realtime session is OpenAI's or, with AI_MODE=fake, the local stand-in (fake-realtime.ts). The agent passed its
// appointment time as an ISO timestamp; here it is the salon's local time, which the model can say as it is.
// Putting a caller through is ours (the agent only mentions transfers in its prompts): once the API allows it (a
// transfer number, the branch open) and the AI has said it's putting them through, the call is handed to the
// provider to dial the salon's transfer number (Twilio: the call is updated with <Dial>, as the agent updated calls
// with <Say>/<Hangup/>). A line whose provider can't do that (Exotel, to be confirmed) refuses the tool, so the AI
// offers to take a message instead; a dial request that fails ends the call as failed, with the reason.
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import { z } from "zod";
import { type CallSetup, RealtimeCall, type RealtimeVoice } from "../realtime/call";
import type { RealtimeConnector } from "../realtime/connector";
import { vadForCall, type VadPresets } from "../realtime/vad-presets";
import type { CallLeg } from "../realtime/call";
import type { CallProvider } from "../telephony/media-streams";
import { type CallContext, type CallStarter, onSharedPhone } from "./incoming-calls";
import { buildMemoryContext, personalizedGreeting, sharedPhonePrompt } from "./customer-memory";
import { buildCallPrompt, campaignBrief } from "./prompt";
import { type CallToolSet, remoteCallTools } from "./remote-tools";

export interface ReceptionistDeps {
  prisma: PrismaClient;
  /** A new realtime connection for each call. */
  connector: () => RealtimeConnector;
  /** The call's tools (production: the API's, remote-tools.ts). */
  tools: (ctx: CallContext) => CallToolSet;
  transcriptionModel?: string;
  now?: () => Date;
  /**
   * How each provider puts a live call through to a number; a provider without one (the browser test call) can't
   * transfer. Phase 18A: the call is given too (its Twilio account: the salon's own or the platform's).
   */
  transfer?: Partial<Record<CallProvider, (providerCallSid: string, to: string, ctx: CallContext) => Promise<void>>>;
  /** Phase 17: turn detection per call language (VOICE_VAD_PRESETS; realtime/vad-presets.ts). */
  vadPresets?: VadPresets;
}

const NO_TRANSFER = "Transfers aren't available on this line: offer to take a message instead.";

/** The agent's mapRealtimeVoice (unknown voices: alloy). */
export function mapRealtimeVoice(voice: string | null): RealtimeVoice {
  const v = (voice ?? "").toLowerCase();
  if (v === "alloy" || v === "echo" || v === "shimmer" || v === "verse" || v === "cedar" || v === "coral") return v;
  return ({ fable: "verse", onyx: "cedar", nova: "coral" } as Record<string, RealtimeVoice>)[v] ?? "alloy";
}

const vadSchema = z.union([
  z.object({ mode: z.literal("semantic_vad"), eagerness: z.enum(["low", "medium", "high", "auto"]).optional() }),
  z.object({ mode: z.literal("server_vad"), threshold: z.number().min(0).max(1).optional(), prefixPaddingMs: z.number().int().min(0).max(5000).optional(), silenceDurationMs: z.number().int().min(0).max(5000).optional() }),
]);

/** The agent's turn-detection settings (AI Agent page), or the agent's defaults when unset or not understood. */
export function vadFrom(config: unknown): CallSetup["vad"] {
  const r = vadSchema.safeParse(config);
  return r.success ? r.data : undefined;
}

/** A date and time as the AI can say it, in a zone. */
const sayWhen = (at: Date, zone: string) =>
  `${new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at)} (${zone})`;

/**
 * The salon and the caller, as the prompt needs them. Phase 13: the caller is the client the call was placed for (a
 * call the AI makes), else the client with the caller's number; a number whose client is in a household with others
 * is a shared family phone (review log #3): no one's details or memory are used and the AI asks whom it is for; a call
 * the AI places to one names its client but leaves their memory out (review item 5). A known client brings their memory (customer-memory.ts); a
 * call the AI makes brings its reason, with the booking or offer it is about.
 */
export async function callFacts(prisma: PrismaClient, ctx: CallContext, now = new Date()) {
  return withTenant(prisma, ctx.tenantId, async (tx) => {
    const salon = await tx.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId }, select: { name: true, businessType: true, country: true, timezone: true } });
    const select = { id: true, firstName: true, lastName: true, householdId: true } as const;
    // A number belongs to at most one client of the salon (clients_tenant_phone_uq); a family shares it through a
    // household, whose other members may have no number of their own.
    const owner = ctx.outbound
      ? await tx.client.findFirst({ where: { tenantId: ctx.tenantId, id: ctx.outbound.clientId, deletedAt: null }, select })
      : ctx.callerE164.startsWith("+")
        ? await tx.client.findFirst({ where: { tenantId: ctx.tenantId, phoneE164: ctx.callerE164, deletedAt: null }, select })
        : null;
    const household = owner?.householdId && !ctx.outbound
      ? await tx.client.findMany({ where: { tenantId: ctx.tenantId, householdId: owner.householdId, deletedAt: null }, orderBy: [{ isPrimaryContact: "desc" }, { createdAt: "asc" }], take: 6, select })
      : [];
    const fullName = (c: { firstName: string; lastName: string | null }) => [c.firstName, c.lastName].filter(Boolean).join(" ");
    const shared = household.length > 1;
    const client = shared ? null : owner;
    const sharedPhone = shared ? sharedPhonePrompt(household.map(fullName)) : null;
    const next = client
      ? await tx.appointment.findFirst({
          where: { tenantId: ctx.tenantId, clientId: client.id, deletedAt: null, status: { in: ["pending", "confirmed"] }, startsAt: { gt: now } },
          orderBy: { startsAt: "asc" },
          select: { startsAt: true, branch: { select: { timezone: true } } },
        })
      : null;
    const upcoming = next ? sayWhen(next.startsAt, next.branch.timezone ?? salon.timezone) : null;
    // Review item 5: a call the AI places to a shared family phone may be answered by someone else in the household, so
    // the client's memory stays out of it (the call is still about that client: name, booking and reason).
    const outboundShared = ctx.outbound && owner ? await onSharedPhone(tx, ctx.tenantId, owner) : false;
    const memory = client && !outboundShared ? await buildMemoryContext(tx, ctx.tenantId, client.id, { excludeCallId: ctx.callId, now }) : null;
    const outbound = ctx.outbound ? { reason: ctx.outbound.reason, description: await outboundReasonText(tx, ctx.tenantId, ctx.outbound, salon.timezone), clientName: client ? fullName(client) : null } : null;
    return {
      salon,
      caller: client ? { name: fullName(client), upcomingAppointment: upcoming } : null,
      memory: memory?.recognized ? { context: memory.promptContext, greeting: personalizedGreeting(memory, now) } : null,
      sharedPhone,
      outbound,
    };
  });
}

/** Why the AI is calling, in a sentence for the model, with the booking or offer it is about. Ours. */
async function outboundReasonText(tx: Tx, tenantId: string, o: NonNullable<CallContext["outbound"]>, salonZone: string): Promise<string> {
  // A workflow's call refers to its run; a run started by a visit (a finished visit) is about that visit.
  const run = o.refType === "workflow_run" && o.refId ? await tx.workflowRun.findFirst({ where: { tenantId, id: o.refId }, select: { subjectType: true, subjectId: true } }) : null;
  const visitId = o.refType === "appointment" ? o.refId : run?.subjectType === "appointment" ? run.subjectId : null;
  const visit = visitId
    ? await tx.appointment.findFirst({
        where: { tenantId, id: visitId },
        select: { startsAt: true, branch: { select: { timezone: true } }, appointmentItems: { where: { deletedAt: null }, orderBy: { startsAt: "asc" }, select: { service: { select: { name: true } }, staff: { select: { name: true } } } } },
      })
    : null;
  const about = visit ? `${visit.appointmentItems.map((i) => `${i.service.name} with ${i.staff.name}`).join(", ") || "a visit"} on ${sayWhen(visit.startsAt, visit.branch.timezone ?? salonZone)}` : null;
  const offer = o.refType === "waitlist" && o.refId
    ? await tx.waitlist.findFirst({ where: { tenantId, id: o.refId }, select: { offerStartsAt: true, offerExpiresAt: true, service: { select: { name: true } } } })
    : null;
  switch (o.reason) {
    case "REMINDER":
      return about ? `A reminder of the booking: ${about}. Confirm it, or help reschedule or cancel.` : "A reminder of the customer's upcoming booking.";
    case "FEEDBACK":
      return about ? `Asking how their visit went: ${about}.` : "Asking how their recent visit went.";
    case "NO_SHOW":
      return about ? `They missed their booking: ${about}. Offer a new time.` : "They missed their last booking. Offer a new time.";
    case "STAFF_ABSENCE_RESCHEDULE":
      return about ? `Their stylist is away for this booking: ${about}. Offer another stylist or time.` : "Their stylist is away for their booking. Offer another stylist or time.";
    case "WAITLIST_OFFER":
      return offer?.offerStartsAt
        ? `A time came free from the waitlist: ${offer.service.name} on ${sayWhen(offer.offerStartsAt, salonZone)}, held${offer.offerExpiresAt ? ` until ${sayWhen(offer.offerExpiresAt, salonZone)}` : ""}.`
        : "A time they were waiting for came free.";
    case "MISSED_CALL_CALLBACK":
      return "Calling back: they called the salon a few minutes ago and nobody could answer.";
    case "REBOOK_DUE":
      return "Their service is due again; offer to book the next visit.";
    case "REACTIVATION":
      return "They haven't visited for a while; invite them back.";
    case "LEAD_FOLLOW_UP":
      return "Following up on their enquiry.";
    case "PAYMENT_DUE":
      return about ? `A payment or deposit is due for: ${about}.` : "A payment or deposit is due.";
    case "PACKAGE_EXPIRY":
      return "Their package or membership is ending soon.";
    case "BIRTHDAY":
      return "Wishing them a happy birthday.";
    case "CAMPAIGN": {
      // A voice campaign's call: its purpose, as the salon wrote it (a marked data block).
      const row = await tx.outboundCall.findFirst({ where: { tenantId, id: o.id }, select: { campaign: { select: { body: true, channel: true, deletedAt: true } } } });
      const c = row?.campaign;
      return campaignBrief(c && c.channel === "voice" && !c.deletedAt ? c.body : null);
    }
    default:
      return about ? `About their booking: ${about}.` : "The salon asked you to call them.";
  }
}

/**
 * Review item 14: the tools the salon left on for its receptionist (agents.enabled_tools). Empty means all of them
 * (the column's default, and how the AI Agent page saves "Everything"); a name that is no tool is ignored; end_call is
 * always there, so the AI can always end the call. transfer_call keeps its own rules (a transfer number, the line).
 */
export function toolAllowed(enabledTools: readonly string[]): (name: string) => boolean {
  if (enabledTools.length === 0) return () => true;
  const on = new Set(enabledTools);
  return (name) => name === "end_call" || on.has(name);
}

export const TOOL_OFF = "Tool is not enabled for this receptionist.";

/** The call's tools: the ones enabled (toolAllowed), transfer_call refused on a line that can't transfer. */
export function callToolSet(base: CallToolSet, enabledTools: readonly string[], canTransfer: boolean): CallToolSet {
  const allowed = toolAllowed(enabledTools);
  return {
    forModel: () => base.forModel().filter((t) => allowed(t.name)),
    run: (name, args, c) =>
      !allowed(name)
        ? Promise.resolve({ success: false, message: TOOL_OFF })
        : name === "transfer_call" && !canTransfer
          ? Promise.resolve({ success: false, message: NO_TRANSFER })
          : base.run(name, args, c),
  };
}

export function receptionistStarter(d: ReceptionistDeps): CallStarter {
  return async (ctx, leg) => {
    const facts = await callFacts(d.prisma, ctx, d.now?.() ?? new Date());
    const dial = d.transfer?.[ctx.provider];
    const to = ctx.agent.transferNumber;
    const sid = ctx.providerCallSid;
    // Phase 18A: a Twilio call whose account isn't there (twilioAccount null) can't be put through.
    const canTransfer = Boolean(dial && sid) && ctx.twilioAccount !== null;
    const tools = callToolSet(d.tools(ctx), ctx.agent.enabledTools, canTransfer);
    // The hand-over to the salon: dial, then save how it went. Once Twilio runs the <Dial> it stops our stream, and that
    // stop ("caller_hung_up") must not be saved as the call's end before this is: the call's stop waits for it.
    let handover: Promise<void> | undefined;
    const phone: CallLeg = {
      play: (p) => leg.play(p),
      clear: () => leg.clear(),
      hangUp: async (reason) => {
        if (reason === "transferred" && canTransfer && dial && sid && to) {
          handover ??= dial(sid, to, ctx).then(
            () => ctx.finish("transferred"),
            (e: unknown) => ctx.finish(`failed: transfer: ${e instanceof Error ? e.message : "dial request failed"}`),
          ).catch(() => undefined);
          await handover;
        }
        await leg.hangUp(reason);
      },
    };
    const prompt = buildCallPrompt({
      salon: facts.salon,
      agent: { name: ctx.agent.name, persona: ctx.agent.persona, greeting: ctx.agent.greeting, language: ctx.agent.language },
      caller: facts.caller,
      memory: facts.memory,
      sharedPhone: facts.sharedPhone,
      outbound: facts.outbound,
      toolNames: tools.forModel().map((t) => t.name),
    });
    const call = new RealtimeCall(
      {
        tenantId: ctx.tenantId,
        callId: ctx.callId,
        instructions: prompt.instructions,
        greeting: prompt.greeting,
        language: ctx.agent.language,
        voice: mapRealtimeVoice(ctx.agent.voice),
        tools,
        transcriptionModel: d.transcriptionModel,
        // The agent's own setting, else the language's (agent language + salon country; realtime/vad-presets.ts).
        vad: vadForCall(vadFrom(ctx.agent.vadConfig), ctx.agent.language, facts.salon.country, d.vadPresets),
      },
      phone,
      d.connector(),
      { onTranscript: (t) => ctx.transcript?.(t), onEnd: (reason) => void ctx.finish(reason).catch(() => undefined) },
    );
    // Started in the background, so the call takes the caller's audio at once: what they say while the realtime session
    // opens is kept and sent first (and then the AI answers them rather than greeting). A start that fails ends the call.
    void call.start().catch((err: unknown) => call.stop(`failed: start: ${err instanceof Error ? err.message : String(err)}`));
    return {
      media: (p) => call.media(p),
      stop: async (reason) => {
        await call.stop(reason);
        await handover;
      },
    };
  };
}

/** The production wiring: the API's tools for this call. */
export function apiTools(apiUrl: string, token: string) {
  return (ctx: CallContext) => remoteCallTools({ apiUrl, token, tenantId: ctx.tenantId, callId: ctx.callId });
}
