// Phase 17: the 50-call voice soak against fake telephony and the local OpenAI stand-in (test/soak/harness.ts):
// 50 calls at once and 50 one after another through the Twilio media-stream path, each greeted, interrupted
// (barge-in), answered (turn-taking) and hung up. Every call completes, barge-in always cancels and truncates, the
// service's own latency stays small, and nothing is left behind: no open calls, no extra handles, heap back to where
// it was (within a margin). `pnpm --filter @salon/voice soak` runs only this and prints the numbers; SOAK_CALLS
// changes the count, SOAK_AI_LATENCY_MS adds a simulated provider delay, SOAK_REPORT_FILE writes the full report as JSON.
import { writeFileSync } from "node:fs";
import { parseVadPresets } from "../src/realtime/vad-presets";
import {
  SoakRig,
  settledHeapMb,
  soak,
  summary,
  withMemory,
  type SoakReport,
  type MemoryReport,
} from "./soak/harness";

const CALLS = Number(process.env.SOAK_CALLS ?? 50);
/** SOAK_AI_LATENCY_MS: a simulated provider delay (session open, each response); the bounds move by it. */
const AI_LATENCY_MS = Number(process.env.SOAK_AI_LATENCY_MS ?? 0);
// Generous bounds for the service's own overhead (in-process AI): a CI machine under load is far from the 300 ms
// endpoint → response gate the agent repo sets for the live provider (docs/realtime-voice-qa-audit-2026-06-18.md).
const MAX_P95_MS = 250;
// Phase 17 review item 9: about 2 MB, per round and in total across the three rounds (from the heap before round 1),
// so a leak of a few KB per call (50 calls × 3 rounds) can't hide in the margin. Measured: well under 1 MB.
const MAX_HEAP_GROWTH_MB = 2;
const MAX_TOTAL_GROWTH_MB = 2;
/** SOAK_VAD_PRESETS: VOICE_VAD_PRESETS for the run; by default fr-CA on server_vad, so the soak sees presets reach calls. */
const PRESETS = parseVadPresets(process.env.SOAK_VAD_PRESETS ?? '{"fr-CA":{"mode":"server_vad","silenceDurationMs":600}}');

jest.setTimeout(180_000);

describe(`voice soak: ${CALLS} calls`, () => {
  const rig = new SoakRig(AI_LATENCY_MS, PRESETS);
  const out: Array<{ report: SoakReport; memory: MemoryReport }> = [];
  let baselineMb = 0;
  let totalGrowthMb: number | null = null;

  beforeAll(async () => {
    await rig.start();
    // Warm-up: lazy module loading and JIT aren't a leak. Then the heap before round 1.
    await soak(rig, "concurrent", 5);
    baselineMb = await settledHeapMb();
  });
  afterAll(async () => {
    await rig.stop();
    const text = out.map((o) => summary(o.report, o.memory)).join("\n");
    process.stdout.write(`\n${text}\nheap before round 1 ${baselineMb} MB, total growth after all rounds ${totalGrowthMb ?? "?"} MB\n`);
    if (process.env.SOAK_REPORT_FILE)
      writeFileSync(process.env.SOAK_REPORT_FILE, JSON.stringify({ baselineHeapMb: baselineMb, totalGrowthMb, rounds: out }, null, 2));
  });

  const check = (report: SoakReport, memory: MemoryReport) => {
    expect(report.results.filter((r) => r.dropped)).toEqual([]);
    expect(report.completed).toBe(CALLS);
    expect(report.bargeInCancelled).toBe(CALLS);
    expect(report.bargeInMs.p95).toBeLessThan(MAX_P95_MS);
    // First audio waits for the session to open and the greeting; an answer waits for its response.
    expect(report.firstAudioMs.p95).toBeLessThan(MAX_P95_MS + 2 * AI_LATENCY_MS);
    expect(report.turnMs.p95).toBeLessThan(MAX_P95_MS + AI_LATENCY_MS);
    for (const s of [report.firstAudioMs, report.bargeInMs, report.turnMs]) expect(s.n).toBe(CALLS);
    expect(memory.openCalls).toBe(0);
    expect(memory.handlesAfter).toBeLessThanOrEqual(memory.handlesBefore + 2);
    expect(memory.heapGrowthMb).toBeLessThan(MAX_HEAP_GROWTH_MB);
    // Every call was started by receptionistStarter with the run's presets: its locale's turn detection.
    for (const r of report.results) {
      const preset = PRESETS[r.language] ?? PRESETS[r.language.split("-")[0]!];
      expect(r.turnDetection?.type).toBe(preset?.mode ?? "semantic_vad");
      if (preset?.mode === "server_vad" && preset.silenceDurationMs !== undefined) expect(r.turnDetection?.silence_duration_ms).toBe(preset.silenceDurationMs);
    }
  };

  it(`${CALLS} concurrent calls: none dropped, barge-in and turn-taking on each, no leak`, async () => {
    const { result, memory } = await withMemory(rig, () => soak(rig, "concurrent", CALLS));
    out.push({ report: result, memory });
    check(result, memory);
  });

  it(`${CALLS} sequential calls: none dropped, barge-in and turn-taking on each, no leak`, async () => {
    const { result, memory } = await withMemory(rig, () => soak(rig, "sequential", CALLS));
    out.push({ report: result, memory });
    check(result, memory);
  });

  it("a second concurrent round leaves the heap where the first did (no growth per call)", async () => {
    const { result, memory } = await withMemory(rig, () => soak(rig, "concurrent", CALLS));
    out.push({ report: result, memory });
    check(result, memory);
    // In total, from before round 1 to after round 3 (150 calls).
    totalGrowthMb = Math.round(((await settledHeapMb()) - baselineMb) * 100) / 100;
    expect(totalGrowthMb).toBeLessThan(MAX_TOTAL_GROWTH_MB);
  });
});
