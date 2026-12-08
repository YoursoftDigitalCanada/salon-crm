// Phase 17 (owner's decision 6): the voice service's per-turn timings as Prometheus histograms on the process registry
// that GET /api/v1/metrics serves (server-kit, Dev B's prom-client setup): time to the greeting's first audio and the
// turn latency from the caller's end of speech to the answer's first audio, labelled by the call's language.
import { metricsRegistry } from "@salon/server-kit";
import { type CallLeg, RealtimeCall } from "../src/realtime/call";
import { FakeRealtime, type FakeTurn } from "../src/realtime/fake-realtime";

const tools = { forModel: () => [], run: async () => ({ success: true, message: "ok" }) };
const leg: CallLeg = { play: () => true, clear: () => undefined, hangUp: () => undefined };

/** A call whose clock moves by `step` ms on every read, so each timing is a known, non-zero number. */
async function call(language: string, script: FakeTurn[], step = 40) {
  let t = 1_000_000;
  const ai = new FakeRealtime(script);
  const c = new RealtimeCall({ tenantId: "t-1", callId: `c-${language}`, instructions: "x", greeting: "Greet.", language, voice: "coral", tools }, leg, ai.connector, {}, () => (t += step));
  await c.start();
  await ai.idle();
  return { ai, c };
}

/** One histogram's count and sum for a language, from the registry as Prometheus would read it. */
async function seen(name: string, language: string) {
  const m = (await metricsRegistry.getMetricsAsJSON()).find((x) => x.name === name) as { values: { metricName?: string; labels: Record<string, string>; value: number }[] } | undefined;
  const of = (suffix: string) => m?.values.find((v) => v.metricName === `${name}_${suffix}` && v.labels.language === language)?.value ?? 0;
  return { count: of("count"), sum: of("sum") };
}

describe("voice turn timings (Prometheus)", () => {
  it("times the greeting's first audio once per call, and each answer after the caller stops speaking", async () => {
    const before = { first: await seen("voice_time_to_first_audio_seconds", "fr-CA"), turn: await seen("voice_turn_latency_seconds", "fr-CA") };
    const t = await call("fr-CA", [{ say: "Bonjour, ici le salon." }, { say: "Bien sûr, mardi à 10 h." }, { say: "Parfait." }]);
    expect((await seen("voice_time_to_first_audio_seconds", "fr-CA")).count).toBe(before.first.count + 1);
    expect((await seen("voice_turn_latency_seconds", "fr-CA")).count).toBe(before.turn.count);

    await t.ai.caller("Je voudrais une coupe mardi");
    await t.ai.idle();
    await t.ai.caller("Oui, merci");
    await t.ai.idle();
    const first = await seen("voice_time_to_first_audio_seconds", "fr-CA");
    const turn = await seen("voice_turn_latency_seconds", "fr-CA");
    // Still one greeting; one answer per caller turn, each a positive time in seconds.
    expect(first.count).toBe(before.first.count + 1);
    expect(first.sum).toBeGreaterThan(before.first.sum);
    expect(turn.count).toBe(before.turn.count + 2);
    expect(turn.sum - before.turn.sum).toBeGreaterThan(0);
    expect(turn.sum - before.turn.sum).toBeLessThan(5);
  });

  it("keeps each language apart, and the metrics text names both histograms", async () => {
    await call("en-CA", [{ say: "Hello, Salon here." }]);
    expect((await seen("voice_time_to_first_audio_seconds", "en-CA")).count).toBeGreaterThanOrEqual(1);
    expect((await seen("voice_time_to_first_audio_seconds", "hi-IN")).count).toBe(0);
    const text = await metricsRegistry.metrics();
    expect(text).toContain("# TYPE voice_time_to_first_audio_seconds histogram");
    expect(text).toContain("# TYPE voice_turn_latency_seconds histogram");
    expect(text).toMatch(/voice_time_to_first_audio_seconds_bucket\{le="0\.3",language="en-CA"/);
  });
});
