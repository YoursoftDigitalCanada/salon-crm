// Starts the salon's AI receptionist on a connected call (PLAN.md §2O; review log #74, steps 2–4; #75). Ported from
// ai-agent-platform (commit 00bfc6a) realtime.gateway.ts `initialize` and realtime-agent-context.service.ts (`load`,
// `mapRealtimeVoice`): read the call's business and caller, build the prompt (prompt.ts), give the model the tools,
// open the realtime session and greet. Changed for the salon CRM: the business is the salon (read inside it, RLS),
// the caller is looked up as this salon's client by caller ID, the tools run in the API (remote-tools.ts), and the
// realtime session is OpenAI's or, with AI_MODE=fake, the local stand-in (fake-realtime.ts). The agent passed its
// appointment time as an ISO timestamp; here it is the salon's local time, which the model can say as it is.
import { type PrismaClient, withTenant } from "@salon/db";
import { z } from "zod";
import { type CallSetup, RealtimeCall, type RealtimeVoice } from "../realtime/call";
import type { RealtimeConnector } from "../realtime/connector";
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
}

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
    const tools = d.tools(ctx);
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
      leg,
      d.connector(),
      { onEnd: (reason) => void ctx.finish(reason).catch(() => undefined) },
    );
    await call.start();
    return { media: (p) => call.media(p), stop: (reason) => call.stop(reason) };
  };
}

/** The production wiring: the API's tools for this call. */
export function apiTools(apiUrl: string, token: string) {
  return (ctx: CallContext) => remoteCallTools({ apiUrl, token, tenantId: ctx.tenantId, callId: ctx.callId });
}
