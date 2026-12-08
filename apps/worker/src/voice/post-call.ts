// voice.post_call (PLAN.md §9: "transcript → summary → timeline → WhatsApp follow-up"). Ported from ai-agent-platform
// (commit 00bfc6a): apps/api/src/modules/transcription/transcript.worker.ts (process: save the segments, then hand the
// transcript to the summary) and call-summary/call-summary.service.ts generateForTranscript (summarize, upsert the
// summary by call, link it to the outbound call), with memory/memory-fact.service.ts extract for the client's facts.
// Changed for the salon CRM: the transcript comes from the call itself (the realtime session's turns, sent by the
// voice service when the call ends) rather than a recording run through speech-to-text; the client is the call's
// (calls.client_id), and the timeline shows the call with its summary (clients timeline reads calls + call_summaries);
// no audit, usage, analytics or Redis cache writes. Re-running a job saves the same rows again (segments replaced,
// summary upserted by call, facts replaced per call, the follow-up message deduped), never a second copy. If the AI
// fails the job fails (BullMQ tries again); the call stays as saved, without a summary.
import { type CallAi, extractMemoryFacts, formatTranscript, summarizeCall } from "@salon/ai-tools";
import { type PrismaClient, withTenant } from "@salon/db";
import type { CallSegment, VoiceMessageJob } from "@salon/shared";

export interface PostCallDeps {
  prisma: PrismaClient;
  ai: CallAi;
  message: (job: VoiceMessageJob) => Promise<void>;
  log?: (m: string) => void;
}

export interface PostCallResult {
  segments: number;
  summary: boolean;
  facts: number;
  followUp: boolean;
}

export async function postCall(d: PostCallDeps, job: { tenantId: string; callId: string; segments: CallSegment[] }): Promise<PostCallResult> {
  const { tenantId, callId } = job;
  const segments = (job.segments ?? [])
    .filter((s) => (s.speaker === "caller" || s.speaker === "agent") && typeof s.text === "string" && s.text.trim())
    .slice(0, 500)
    .map((s) => ({ speaker: s.speaker, text: s.text.trim().slice(0, 4000), startMs: Math.max(0, Math.round(s.startMs) || 0), endMs: Math.max(0, Math.round(s.endMs) || 0) }));

  // 1. The call and its transcript (read and written inside the salon: another salon's call isn't there).
  const call = await withTenant(d.prisma, tenantId, async (tx) => {
    const c = await tx.call.findFirst({
      where: { id: callId, deletedAt: null },
      include: { agent: { select: { name: true } }, client: { select: { id: true, phoneE164: true, householdId: true, deletedAt: true } }, outboundCalls: { where: { deletedAt: null }, take: 1 } },
    });
    if (!c) return null;
    await tx.callTranscriptSegment.deleteMany({ where: { tenantId, callId } });
    if (segments.length) await tx.callTranscriptSegment.createMany({ data: segments.map((s) => ({ tenantId, callId, ...s })) });
    return c;
  });
  if (!call) return { segments: 0, summary: false, facts: 0, followUp: false };
  const transcript = formatTranscript(segments);
  // Nothing was said (a voicemail, a hang-up): nothing to summarize (the agent refuses an empty transcript too).
  if (!transcript) return { segments: 0, summary: false, facts: 0, followUp: false };

  // 2. The summary (throws when the AI can't be reached: the job is tried again, the call stays without one).
  const s = await summarizeCall(d.ai, {
    transcript,
    caller: call.direction === "inbound" ? call.fromE164 : call.toE164,
    called: call.direction === "inbound" ? call.toE164 : call.fromE164,
    agentName: call.agent?.name ?? "AI receptionist",
    startedAt: call.startedAt,
    durationS: call.durationS,
    user: tenantId,
  });

  // 3. Memory facts about the client: not on a family's shared phone (whose facts would they be? review log #3).
  const client = call.client && !call.client.deletedAt ? call.client : null;
  const shared = client?.householdId ? (await withTenant(d.prisma, tenantId, (tx) => tx.client.count({ where: { tenantId, householdId: client.householdId, deletedAt: null } }))) > 1 : false;
  let facts: Awaited<ReturnType<typeof extractMemoryFacts>> = [];
  if (client && !shared) {
    facts = await extractMemoryFacts(d.ai, { transcript, user: tenantId }).catch((err: unknown) => {
      d.log?.(`voice.post_call ${callId}: memory facts not extracted: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    });
  }

  // 4. Saved together: the summary (one per call), the facts (this call's replaced), the outbound call's outcome.
  await withTenant(d.prisma, tenantId, async (tx) => {
    const data = { summary: s.summary, intent: s.intent, sentiment: s.sentiment, outcome: s.outcome, nextAction: s.nextAction, followUpRequired: s.followUpRequired, confidence: s.confidenceScore, deletedAt: null };
    await tx.callSummary.upsert({ where: { callId }, create: { tenantId, callId, ...data }, update: data });
    if (client && !shared) {
      await tx.memoryFact.deleteMany({ where: { tenantId, sourceCallId: callId } });
      if (facts.length) await tx.memoryFact.createMany({ data: facts.map((f) => ({ tenantId, clientId: client.id, sourceCallId: callId, type: f.factType, factKey: f.factKey, fact: f.factValue, confidence: f.confidence })) });
    }
    const o = call.outboundCalls[0];
    // The agent's linkOutboundSummary: the outcome of the call the AI placed. A re-run's summary replaces it (review
    // item 10), except a voicemail, which the call itself set and stays.
    if (o) await tx.outboundCall.updateMany({ where: { id: o.id, OR: [{ outcome: null }, { outcome: { not: "voicemail" } }] }, data: { outcome: s.outcome } });
  });

  // 5. A WhatsApp follow-up when the call left something to do for a known client (once per call).
  const followUp = Boolean(s.followUpRequired && client?.phoneE164?.startsWith("+"));
  if (followUp) await d.message({ tenantId, kind: "call_follow_up", phone: client!.phoneE164!, clientId: client!.id, callId, dedupeKey: `call_follow_up:${callId}` });
  return { segments: segments.length, summary: true, facts: client && !shared ? facts.length : 0, followUp };
}
