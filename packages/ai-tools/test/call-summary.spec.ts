// The post-call summary and memory facts (copied from the agent's call-summary and memory-fact services) and the
// deterministic AI_MODE=fake stand-in.
import { AiUnavailableError, type AiFetch } from "../src";
import { extractMemoryFacts, fakeCallAi, formatTranscript, MAX_FACTS_PER_CALL, MEMORY_FACT_INSTRUCTIONS, normalizeFacts, parseStructuredSummary, summarizeCall, SUMMARY_INPUT_LIMIT, SUMMARY_INSTRUCTIONS } from "../src/call-summary";

const meta = { caller: "+14165550100", called: "+15145550100", agentName: "Aria", startedAt: new Date("2026-12-08T10:00:00Z"), durationS: 61 };
const lines = [
  { speaker: "caller", startMs: 0, text: "Hi, I'd like to move my haircut. My name is Mira." },
  { speaker: "agent", startMs: 4000, text: "Sure, I rescheduled it to Friday." },
  { speaker: "caller", startMs: 65_000, text: "Thank you. I prefer Rahul as my stylist." },
];

describe("formatTranscript", () => {
  it("writes the agent's [hh:mm:ss] speaker: text lines, skipping empty turns", () => {
    expect(formatTranscript([...lines, { speaker: "agent", startMs: 3_700_000, text: "  " }])).toBe(
      "[00:00:00] caller: Hi, I'd like to move my haircut. My name is Mira.\n[00:00:04] agent: Sure, I rescheduled it to Friday.\n[00:01:05] caller: Thank you. I prefer Rahul as my stylist.",
    );
  });
});

describe("parseStructuredSummary (the agent's)", () => {
  it("reads JSON, in a code fence too, and normalizes enums to the CRM's", () => {
    expect(parseStructuredSummary('```json\n{"summary":"S","intent":"I","sentiment":"POSITIVE","outcome":"BOOKED_APPOINTMENT","nextAction":" ","followUpRequired":1,"confidenceScore":3}\n```')).toEqual({
      summary: "S",
      intent: "I",
      sentiment: "positive",
      outcome: "no_outcome",
      nextAction: null,
      followUpRequired: false,
      confidenceScore: 1,
    });
    expect(parseStructuredSummary('noise {"outcome":"rescheduled","sentiment":"bad"} noise')).toMatchObject({ summary: "Summary unavailable.", intent: "General Inquiry", outcome: "rescheduled", sentiment: "neutral", confidenceScore: 0.7 });
    expect(parseStructuredSummary("not json")).toMatchObject({ outcome: "no_outcome" });
  });
});

describe("normalizeFacts (the agent's)", () => {
  it("keeps facts at 0.5 or more with a key and a value, unknown types as CUSTOM", () => {
    expect(
      normalizeFacts([
        { factType: "PREFERENCE", factKey: "Favourite Stylist!", factValue: " Rahul ", confidence: 0.9 },
        { factType: "WHATEVER", factKey: "k", factValue: "v" },
        { factKey: "low", factValue: "x", confidence: 0.4 },
        { factKey: "", factValue: "x" },
        "junk",
      ]),
    ).toEqual([
      { factType: "PREFERENCE", factKey: "favourite_stylist", factValue: "Rahul", confidence: 0.9 },
      { factType: "CUSTOM", factKey: "k", factValue: "v", confidence: 0.7 },
    ]);
  });
});

describe("with the AI_MODE=fake stand-in", () => {
  const ai = { fetch: fakeCallAi(), apiKey: "fake", model: "fake-model" };

  it("summarizes deterministically: the same transcript, the same summary", async () => {
    const transcript = formatTranscript(lines);
    const a = await summarizeCall(ai, { transcript, ...meta });
    expect(a).toEqual({
      summary: "Caller said: Hi, I'd like to move my haircut. My name is Mira.",
      intent: "Reschedule",
      sentiment: "positive",
      outcome: "rescheduled",
      nextAction: null,
      followUpRequired: false,
      confidenceScore: 0.8,
      model: "fake-model",
    });
    expect(await summarizeCall(ai, { transcript, ...meta })).toEqual(a);
    const back = await summarizeCall(ai, { transcript: formatTranscript([{ speaker: "caller", startMs: 0, text: "Please call me back tomorrow." }]), ...meta });
    expect(back).toMatchObject({ followUpRequired: true, nextAction: "Call the client back", outcome: "info" });
  });

  it("extracts facts", async () => {
    expect(await extractMemoryFacts(ai, { transcript: formatTranscript(lines) })).toEqual([
      { factType: "USER_INFO", factKey: "name", factValue: "Mira", confidence: 0.9 },
      { factType: "PREFERENCE", factKey: "preference", factValue: "Rahul as my stylist", confidence: 0.8 },
    ]);
    expect(await extractMemoryFacts(ai, { transcript: "" })).toEqual([]);
  });

  it("fails like an unreachable AI on FAIL_AI", async () => {
    await expect(summarizeCall(ai, { transcript: "[00:00:00] caller: FAIL_AI", ...meta })).rejects.toBeInstanceOf(AiUnavailableError);
  });
});

describe("the request (live shape)", () => {
  it("sends the agent's instructions, the call metadata and the transcript, with no tools", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetch: AiFetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return { ok: true, status: 200, json: async () => ({ model: "m", output_text: '{"facts":[]}' }) };
    };
    await summarizeCall({ fetch, apiKey: "k", model: "m" }, { transcript: "T", ...meta });
    await extractMemoryFacts({ fetch, apiKey: "k", model: "m" }, { transcript: "T" });
    expect(bodies[0]).toMatchObject({ model: "m", instructions: SUMMARY_INSTRUCTIONS });
    expect(bodies[0]).not.toHaveProperty("tools");
    expect((bodies[0]!.input as Array<{ content: string }>)[0]!.content).toBe(
      "Call metadata:\nCaller: +14165550100\nCalled: +15145550100\nAgent: Aria\nStarted: 2026-12-08T10:00:00.000Z\nDuration seconds: 61\n\nTranscript:\nT",
    );
    expect(bodies[1]).toMatchObject({ instructions: MEMORY_FACT_INSTRUCTIONS, input: [{ role: "user", content: "Conversation transcript:\nT" }] });
  });
});

describe("review fixes (items 10 and 13)", () => {
  const says = (text: string, seen?: string[]): AiFetch => async (_u, init) => {
    seen?.push(init.body);
    return { ok: true, status: 200, json: async () => ({ model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }] }) };
  };
  const live = (f: AiFetch) => ({ fetch: f, apiKey: "k", model: "m" });

  it("followUpRequired is true only for true or \"true\"", () => {
    const f = (v: unknown) => parseStructuredSummary(JSON.stringify({ followUpRequired: v })).followUpRequired;
    expect([true, "true"].map(f)).toEqual([true, true]);
    expect([false, "false", 1, "yes", "TRUE", null, {}].map(f)).toEqual([false, false, false, false, false, false, false]);
  });

  it("an answer with no JSON object throws (the job retries); a JSON object, even an empty one, is read", async () => {
    for (const text of ["Sorry, I can't help.", "[1]", "null", '{"summary": "S", "outcome": ']) await expect(summarizeCall(live(says(text)), { transcript: "t", ...meta })).rejects.toThrow("The AI's call summary was not JSON");
    await expect(summarizeCall(live(says('noise {"summary":"S"} noise')), { transcript: "t", ...meta })).resolves.toMatchObject({ summary: "S" });
    await expect(summarizeCall(live(says("{}")), { transcript: "t", ...meta })).resolves.toMatchObject({ summary: "Summary unavailable." });
  });

  it("fact extraction cuts the transcript at SUMMARY_INPUT_LIMIT and keeps at most 20 facts", async () => {
    const seen: string[] = [];
    const facts = Array.from({ length: 30 }, (_, i) => ({ factType: "PREFERENCE", factKey: `k${i}`, factValue: `v${i}`, confidence: 0.9 }));
    const got = await extractMemoryFacts(live(says(JSON.stringify({ facts }), seen)), { transcript: "z".repeat(SUMMARY_INPUT_LIMIT + 10_000) });
    expect(got).toHaveLength(MAX_FACTS_PER_CALL);
    expect(MAX_FACTS_PER_CALL).toBe(20);
    expect(got[19]).toMatchObject({ factKey: "k19" });
    const content = (JSON.parse(seen[0]!) as { input: Array<{ content: string }> }).input[0]!.content;
    expect(content).toBe(`Conversation transcript:\n${"z".repeat(SUMMARY_INPUT_LIMIT)}`);
  });
});
