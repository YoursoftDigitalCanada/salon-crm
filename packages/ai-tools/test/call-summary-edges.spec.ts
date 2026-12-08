// QA edge cases for the post-call summary parsing (Phase 13): malformed AI answers, unknown values, size limits.
import type { AiFetch } from "../src";
import { CALL_OUTCOMES, extractMemoryFacts, parseStructuredSummary, summarizeCall } from "../src/call-summary";

const meta = { caller: "+14165550100", called: "+15145550100", agentName: "Aria", startedAt: null, durationS: null };
const answering = (text: string, seen?: string[]): AiFetch => async (_u, init) => {
  seen?.push(init.body);
  return { ok: true, status: 200, json: async () => ({ model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }] }) };
};
const ai = (f: AiFetch) => ({ fetch: f, apiKey: "k", model: "m" });
const DEFAULTS = { summary: "Summary unavailable.", intent: "General Inquiry", sentiment: "neutral", outcome: "no_outcome", nextAction: null, followUpRequired: false, confidenceScore: 0.7 };

describe("parseStructuredSummary on bad answers", () => {
  it.each([
    ["empty", ""],
    ["plain words", "I could not summarise this call."],
    ["a JSON array", '[{"summary":"S"}]'],
    ["a JSON string", '"just a string"'],
    ["null", "null"],
    ["broken JSON", '{"summary": "S", "outcome": '],
    ["two objects", '{"summary":"A"} and {"summary":"B"}'],
  ])("%s -> the agent's defaults", (_name, text) => {
    expect(parseStructuredSummary(text)).toEqual(DEFAULTS);
  });

  it("unknown or wrong-typed values fall back one by one", () => {
    expect(parseStructuredSummary(JSON.stringify({ summary: "  ", intent: 5, sentiment: "Happy", outcome: "BOOKED", nextAction: "", followUpRequired: 0, confidenceScore: -3 }))).toEqual({ ...DEFAULTS, outcome: "booked", confidenceScore: 0 });
    for (const outcome of ["voicemail", "lead_qualified", "BOOKED_APPOINTMENT", 3, null]) expect(parseStructuredSummary(JSON.stringify({ outcome })).outcome).toBe("no_outcome");
    for (const o of CALL_OUTCOMES) expect(parseStructuredSummary(JSON.stringify({ outcome: o.toUpperCase() })).outcome).toBe(o);
    expect(parseStructuredSummary('{"confidenceScore":"0.4"}').confidenceScore).toBe(0.4);
    expect(parseStructuredSummary('{"confidenceScore":null}').confidenceScore).toBe(0);
  });

  it("followUpRequired as the string \"false\" counts as false (review item 10: only true or \"true\" is a follow-up)", () => {
    expect(parseStructuredSummary('{"followUpRequired":"false"}').followUpRequired).toBe(false);
  });

  it("caps long fields: summary 2000, intent 200, nextAction 1000", () => {
    const s = parseStructuredSummary(JSON.stringify({ summary: "s".repeat(5000), intent: "i".repeat(500), nextAction: "n".repeat(3000) }));
    expect([s.summary.length, s.intent.length, s.nextAction!.length]).toEqual([2000, 200, 1000]);
  });

  it("reads JSON wrapped in a fence without a language, or with text around it", () => {
    expect(parseStructuredSummary('```\n{"summary":"S","outcome":"info"}\n```')).toMatchObject({ summary: "S", outcome: "info" });
    expect(parseStructuredSummary('Here you go: {"summary":"S"} hope that helps')).toMatchObject({ summary: "S" });
  });
});

describe("summarizeCall / extractMemoryFacts size limits", () => {
  it("sends at most 45 000 characters of transcript, whatever its length", async () => {
    const seen: string[] = [];
    await summarizeCall(ai(answering("{}", seen)), { transcript: "y".repeat(200_000), ...meta });
    const content = (JSON.parse(seen[0]!) as { input: Array<{ content: string }> }).input[0]!.content;
    expect(content.split("Transcript:\n")[1]!.length).toBe(45_000);
  });

  it("an empty AI answer is an error (the job retries), not an empty summary", async () => {
    await expect(summarizeCall(ai(answering("")), { transcript: "[00:00:00] caller: hi", ...meta })).rejects.toThrow(/empty/);
  });

  it("memory-fact extraction sends the transcript cut at 45 000 characters (review item 13)", async () => {
    const seen: string[] = [];
    await extractMemoryFacts(ai(answering('{"facts":[]}', seen)), { transcript: "z".repeat(200_000) });
    expect(seen[0]!.length).toBeLessThan(45_000 + 2_000);
  });

  it("facts: garbage or a non-array answer gives none", async () => {
    for (const text of ["no", '{"facts":"x"}', '{"facts":[{"factKey":1,"factValue":"v"}]}', "[1,2]"]) expect(await extractMemoryFacts(ai(answering(text)), { transcript: "t" })).toEqual([]);
  });
});
