// The post-call summary and memory facts of a call (PLAN.md §9 voice.post_call).
// Copied from ai-agent-platform (commit 00bfc6a):
// - apps/api/src/modules/call-summary/call-summary.service.ts: generateForTranscript's request (the call metadata lines
//   and the transcript, cut at 45 000 characters), summarizationPrompt, parseStructuredSummary, parseJsonObject,
//   readString, nullableString, normalizeSentiment, normalizeOutcome and clamp.
// - apps/api/src/modules/transcription/transcript.worker.ts: formatSegment / formatTimestamp ("[hh:mm:ss] speaker: text").
// - apps/api/src/modules/memory/memory-fact.service.ts: extract's instructions, parseFacts, normalizeFacts, normalizeKey.
// Changed for the salon CRM: the outcome list is the CRM's call outcomes (booked, rescheduled, cancelled, feedback, info,
// transfer, no_outcome; voicemail is set by the call itself) instead of the agent's lead outcomes, and sentiment is
// returned lower-case (the CRM's enum); the request goes through generate() (Responses API, no tools) instead of the
// agent's OpenAiProvider; no Redis cache, audit, usage or analytics writes (the worker saves the result). The fact
// extractor reads the call's transcript lines rather than chat messages. `fakeCallAi` is ours: a deterministic local
// stand-in for AI_MODE=fake.
import { type AiFetch, generate } from "./responses";

export const SUMMARY_INPUT_LIMIT = 45_000;
/** The most memory facts kept from one call (review item 13; ours, the agent keeps all). */
export const MAX_FACTS_PER_CALL = 20;

export const CALL_OUTCOMES = ["booked", "rescheduled", "cancelled", "feedback", "info", "transfer", "no_outcome"] as const;
export type SummaryOutcome = (typeof CALL_OUTCOMES)[number];
export type SummarySentiment = "positive" | "neutral" | "negative";

export interface StructuredSummary {
  summary: string;
  intent: string;
  sentiment: SummarySentiment;
  outcome: SummaryOutcome;
  nextAction: string | null;
  followUpRequired: boolean;
  confidenceScore: number;
}

export interface ExtractedMemoryFact {
  factType: string;
  factKey: string;
  factValue: string;
  confidence: number;
}

export interface TranscriptLine {
  speaker: string;
  startMs: number;
  text: string;
}

export interface CallAi {
  fetch: AiFetch;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  baseUrl?: string;
}

/** The agent's formatSegment, per line. */
export function formatTranscript(lines: TranscriptLine[]): string {
  return lines
    .filter((l) => l.text.trim())
    .map((l) => `[${formatTimestamp(l.startMs)}] ${l.speaker}: ${l.text.trim()}`)
    .join("\n");
}

function formatTimestamp(milliseconds: number): string {
  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds].map((value) => String(value).padStart(2, "0")).join(":");
}

export const SUMMARY_INSTRUCTIONS = [
  "You generate structured CRM call summaries from text transcripts only.",
  "Do not use or infer from audio. Do not invent facts.",
  "Return only valid JSON, no markdown.",
  "Required JSON keys: summary, intent, sentiment, outcome, nextAction, followUpRequired, confidenceScore.",
  "sentiment must be one of POSITIVE, NEUTRAL, NEGATIVE.",
  `outcome must be one of ${CALL_OUTCOMES.join(", ")}.`,
  "confidenceScore must be a number from 0 to 1.",
  "Keep summary under 90 words. Make nextAction null if no clear next action exists.",
].join("\n");

export const MEMORY_FACT_INSTRUCTIONS = [
  "Extract durable structured memory facts from the conversation transcript.",
  "Return only valid JSON with this shape:",
  '{"facts":[{"factType":"USER_INFO|BUSINESS_INFO|APPOINTMENT|CONTACT|PREFERENCE|CUSTOM","factKey":"short_key","factValue":"fact value","confidence":0.0}]}',
  "Use confidence from 0 to 1. Do not include uncertain facts below 0.5 confidence.",
  'Do not invent facts. If no facts exist, return {"facts":[]}.',
].join("\n");

/** The agent's generateForTranscript request and parsing. Throws AiUnavailableError when the AI can't be reached. */
export async function summarizeCall(
  ai: CallAi,
  input: { transcript: string; caller: string; called: string; agentName: string; startedAt: Date | null; durationS: number | null; user?: string },
): Promise<StructuredSummary & { model: string }> {
  const r = await generate({
    ...ai,
    instructions: SUMMARY_INSTRUCTIONS,
    messages: [
      {
        role: "user",
        content: [
          "Call metadata:",
          `Caller: ${input.caller}`,
          `Called: ${input.called}`,
          `Agent: ${input.agentName}`,
          `Started: ${input.startedAt ? input.startedAt.toISOString() : "unknown"}`,
          `Duration seconds: ${input.durationS ?? "unknown"}`,
          "",
          "Transcript:",
          input.transcript.slice(0, SUMMARY_INPUT_LIMIT),
        ].join("\n"),
      },
    ],
    tools: [],
    runTool: async () => ({ success: false, message: "No tools." }),
    user: input.user,
  });
  // Review item 10 (ours): an answer with no JSON object in it is an error, so voice.post_call retries, rather than the
  // agent's defaults saved as if the AI had said them.
  if (readJsonObject(r.content) === null) throw new Error("The AI's call summary was not JSON");
  return { ...parseStructuredSummary(r.content), model: r.model };
}

/** The agent's MemoryFactService.extract. */
export async function extractMemoryFacts(ai: CallAi, input: { transcript: string; user?: string }): Promise<ExtractedMemoryFact[]> {
  if (!input.transcript.trim()) return [];
  const r = await generate({
    ...ai,
    instructions: MEMORY_FACT_INSTRUCTIONS,
    // Review item 13 (ours): cut at the summary's limit, as summarizeCall is.
    messages: [{ role: "user", content: `Conversation transcript:\n${input.transcript.slice(0, SUMMARY_INPUT_LIMIT)}` }],
    tools: [],
    runTool: async () => ({ success: false, message: "No tools." }),
    user: input.user,
  });
  return normalizeFacts(parseFacts(r.content)).slice(0, MAX_FACTS_PER_CALL);
}

export function parseStructuredSummary(content: string): StructuredSummary {
  const parsed = parseJsonObject(content);
  return {
    summary: readString(parsed.summary, "Summary unavailable.").slice(0, 2000),
    intent: readString(parsed.intent, "General Inquiry").slice(0, 200),
    sentiment: normalizeSentiment(parsed.sentiment),
    outcome: normalizeOutcome(parsed.outcome),
    nextAction: nullableString(parsed.nextAction)?.slice(0, 1000) ?? null,
    // Review item 10 (changed from the agent's Boolean(), which made "false" true): only true or "true".
    followUpRequired: parsed.followUpRequired === true || parsed.followUpRequired === "true",
    confidenceScore: clamp(Number(parsed.confidenceScore), 0, 1, 0.7),
  };
}

function parseJsonObject(content: string): Record<string, unknown> {
  return readJsonObject(content) ?? {};
}

/** The agent's parseJsonObject, with null (instead of {}) when there is no JSON object to read. */
function readJsonObject(content: string): Record<string, unknown> | null {
  const trimmed = content.trim().replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```$/i, "").trim();
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      const inner = JSON.parse(match[0]) as unknown;
      return inner && typeof inner === "object" && !Array.isArray(inner) ? (inner as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
}

function readString(value: unknown, fallback: string) {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function nullableString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeSentiment(value: unknown): SummarySentiment {
  const v = typeof value === "string" ? value.toLowerCase() : "";
  return v === "positive" || v === "negative" || v === "neutral" ? v : "neutral";
}

function normalizeOutcome(value: unknown): SummaryOutcome {
  const v = typeof value === "string" ? value.toLowerCase() : "";
  return (CALL_OUTCOMES as readonly string[]).includes(v) ? (v as SummaryOutcome) : "no_outcome";
}

function clamp(value: number, min: number, max: number, fallback: number) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

const FACT_TYPES = new Set(["USER_INFO", "BUSINESS_INFO", "APPOINTMENT", "CONTACT", "PREFERENCE", "CUSTOM"]);

function parseFacts(content: string): unknown[] {
  try {
    const json = content.match(/\{[\s\S]*\}/)?.[0] ?? content;
    const parsed = JSON.parse(json) as { facts?: unknown };
    return Array.isArray(parsed.facts) ? parsed.facts : [];
  } catch {
    return [];
  }
}

export function normalizeFacts(facts: unknown[]): ExtractedMemoryFact[] {
  return facts
    .map((fact) => {
      if (!isFactObject(fact)) return null;
      const factType = FACT_TYPES.has(String(fact.factType)) ? String(fact.factType) : "CUSTOM";
      const factKey = normalizeKey(fact.factKey);
      const factValue = fact.factValue.trim().slice(0, 1000);
      const confidence = clamp(Number(fact.confidence ?? 0.7), 0, 1, 0.7);
      if (!factKey || !factValue || confidence < 0.5) return null;
      return { factType, factKey, factValue, confidence };
    })
    .filter((fact): fact is ExtractedMemoryFact => Boolean(fact));
}

function isFactObject(value: unknown): value is { factType?: string; factKey: string; factValue: string; confidence?: number } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { factKey?: unknown }).factKey === "string" &&
    typeof (value as { factValue?: unknown }).factValue === "string"
  );
}

function normalizeKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
}

/**
 * AI_MODE=fake: a deterministic stand-in for OpenAI's Responses API that answers the summary and fact requests above
 * from the transcript's words alone (ours; no network, no key). The summary is the caller's first line; the outcome is
 * read from words in the transcript ("booked", "reschedul", "cancel", "transfer", "feedback"), else info; a caller who
 * asks to be called back ("call me back", "call back") needs a follow-up; "I prefer …" / "my name is …" become facts.
 * A transcript containing "FAIL_AI" answers 503, to test a failing AI. Anything else answers "{}".
 */
export function fakeCallAi(): AiFetch {
  return async (_url, init) => {
    const req = JSON.parse(init.body) as { instructions?: string; input?: Array<{ content?: string }> };
    const text = (req.input ?? []).map((m) => m.content ?? "").join("\n");
    if (text.includes("FAIL_AI")) return { ok: false, status: 503, json: async () => ({ error: { message: "stand-in error" } }) };
    const answer = (out: unknown) => ({
      ok: true,
      status: 200,
      json: async () => ({ id: "resp_fake", model: "fake-model", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(out) }] }] }),
    });
    const lines = text.split("\n").filter((l) => /^\[\d{2}:\d{2}:\d{2}\] /.test(l));
    const said = lines.map((l) => l.replace(/^\[[^\]]+\] [a-z]+: /, ""));
    const lower = said.join(" ").toLowerCase();
    if (req.instructions === SUMMARY_INSTRUCTIONS) {
      const first = lines.find((l) => /^\[[^\]]+\] caller: /.test(l))?.replace(/^\[[^\]]+\] caller: /, "") ?? said[0] ?? "";
      const outcome = /\bbooked\b/.test(lower) ? "booked" : /reschedul/.test(lower) ? "rescheduled" : /cancel/.test(lower) ? "cancelled" : /transfer/.test(lower) ? "transfer" : /feedback/.test(lower) ? "feedback" : said.length ? "info" : "no_outcome";
      const followUp = /call (me )?back/.test(lower);
      return answer({
        summary: first ? `Caller said: ${first}`.slice(0, 300) : "Nothing was said.",
        intent: outcome === "booked" ? "Booking" : outcome === "rescheduled" ? "Reschedule" : outcome === "cancelled" ? "Cancellation" : "General Inquiry",
        sentiment: /thank/.test(lower) ? "POSITIVE" : "NEUTRAL",
        outcome,
        nextAction: followUp ? "Call the client back" : null,
        followUpRequired: followUp,
        confidenceScore: 0.8,
      });
    }
    if (req.instructions === MEMORY_FACT_INSTRUCTIONS) {
      const facts: ExtractedMemoryFact[] = [];
      for (const s of said) {
        const pref = /\bI prefer ([^.?!]+)/i.exec(s);
        if (pref) facts.push({ factType: "PREFERENCE", factKey: "preference", factValue: pref[1]!.trim(), confidence: 0.8 });
        const name = /\bmy name is ([^.?!,]+)/i.exec(s);
        if (name) facts.push({ factType: "USER_INFO", factKey: "name", factValue: name[1]!.trim(), confidence: 0.9 });
      }
      return answer({ facts });
    }
    return answer({});
  };
}
