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
import { type PrismaClient, withTenant } from "@salon/db";
import { z } from "zod";
import { type CallSetup, RealtimeCall, type RealtimeVoice } from "../realtime/call";
import type { RealtimeConnector } from "../realtime/connector";
import type { CallLeg } from "../realtime/call";
import type { CallProvider } from "../telephony/media-streams";
import type { CallContext, CallStarter } from "./incoming-calls";
import { buildCallPrompt } from "./prompt";
import { type CallToolSet, remoteCallTools } from "./remote-tools";

export interface ReceptionistDeps {
  prisma: PrismaClient;
  /** A new realtime connection for each call. */
  connector: () => RealtimeConnector;
  /** The call's tools (production: the API's, remote-tools.ts). */
  tools: (ctx: CallContext) => CallToolSet;
  transcriptionModel?: string;
  now?: () => Date;
  /** How each provider puts a live call through to a number; a provider without one (the browser test call) can't transfer. */
  transfer?: Partial<Record<CallProvider, (providerCallSid: string, to: string) => Promise<void>>>;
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

/** The salon and the caller, as the prompt needs them. */
export async function callFacts(prisma: PrismaClient, ctx: CallContext, now = new Date()) {
  return withTenant(prisma, ctx.tenantId, async (tx) => {
    const salon = await tx.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId }, select: { name: true, businessType: true, country: true, timezone: true } });
    const client = ctx.callerE164.startsWith("+")
      ? await tx.client.findFirst({ where: { tenantId: ctx.tenantId, phoneE164: ctx.callerE164, deletedAt: null }, select: { id: true, firstName: true, lastName: true } })
      : null;
    const next = client
      ? await tx.appointment.findFirst({
          where: { tenantId: ctx.tenantId, clientId: client.id, deletedAt: null, status: { in: ["pending", "confirmed"] }, startsAt: { gt: now } },
          orderBy: { startsAt: "asc" },
          select: { startsAt: true, branch: { select: { timezone: true } } },
        })
      : null;
    const zone = next?.branch.timezone ?? salon.timezone;
    const upcoming = next
      ? `${new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(next.startsAt)} (${zone})`
      : null;
    return { salon, caller: client ? { name: [client.firstName, client.lastName].filter(Boolean).join(" "), upcomingAppointment: upcoming } : null };
  });
}

export function receptionistStarter(d: ReceptionistDeps): CallStarter {
  return async (ctx, leg) => {
    const facts = await callFacts(d.prisma, ctx, d.now?.() ?? new Date());
    const dial = d.transfer?.[ctx.provider];
    const to = ctx.agent.transferNumber;
    const sid = ctx.providerCallSid;
    const canTransfer = Boolean(dial && sid);
    const base = d.tools(ctx);
    const tools: CallToolSet = {
      forModel: () => base.forModel(),
      run: (name, args, c) => (name === "transfer_call" && !canTransfer ? Promise.resolve({ success: false, message: NO_TRANSFER }) : base.run(name, args, c)),
    };
    // The hand-over to the salon: dial, then save how it went. Once Twilio runs the <Dial> it stops our stream, and that
    // stop ("caller_hung_up") must not be saved as the call's end before this is: the call's stop waits for it.
    let handover: Promise<void> | undefined;
    const phone: CallLeg = {
      play: (p) => leg.play(p),
      clear: () => leg.clear(),
      hangUp: async (reason) => {
        if (reason === "transferred" && dial && sid && to) {
          handover ??= dial(sid, to).then(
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
        vad: vadFrom(ctx.agent.vadConfig),
      },
      phone,
      d.connector(),
      { onEnd: (reason) => void ctx.finish(reason).catch(() => undefined) },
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
