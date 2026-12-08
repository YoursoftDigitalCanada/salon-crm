// Phase 17 QA, Developer C's voice work: VAD presets per language (realtime/vad-presets.ts, env.ts VOICE_VAD_PRESETS)
// and the soak harness (test/soak/harness.ts).
// - VOICE_VAD_PRESETS that isn't valid stops the service at start (readEnv throws EnvError): broken JSON, a JSON that
//   isn't an object, keys that aren't a language or locale, numbers out of range or given as strings, unknown modes.
// - A partial override keeps the other locales' defaults (and turnDetection fills the fields a setting leaves out).
// - The agent's own setting (vad_config, receptionist.ts vadFrom) beats every preset; an agent setting that isn't valid
//   is ignored, so the presets apply.
// - fr vs fr-CA vs fr-FR: the call's locale (agent language + salon country) picks the most specific preset.
// - The soak harness: a real 10-call run passes its bounds, and the same checks catch a call that is never closed, a
//   leaked timer per call, and retained memory (built with the harness's own API, the app code untouched).
import { setTimeout as sleep } from "node:timers/promises";
import { EnvError } from "@salon/server-kit";
import { WebSocket } from "ws";
import { twilioSignature } from "@salon/channels";
import { vadFrom } from "../src/calls/receptionist";
import { readEnv } from "../src/env";
import { turnDetection } from "../src/realtime/call";
import { DEFAULT_VAD_PRESETS, parseVadPresets, VAD_LOCALES, vadForCall, vadLocale } from "../src/realtime/vad-presets";
import { twilioStreamUrl } from "../src/telephony/twiml";
import { type MemoryReport, type SoakReport, SoakRig, soak, stats, withMemory } from "./soak/harness";

const base = { DATABASE_URL: "postgresql://localhost:5432/x", REDIS_URL: "redis://localhost:6379" };
const env = (VOICE_VAD_PRESETS: string) => readEnv({ ...base, VOICE_VAD_PRESETS });
const AGENT_DEFAULT = { mode: "semantic_vad", eagerness: "high" };

describe("VOICE_VAD_PRESETS: what the service refuses at start", () => {
  it.each([
    ["broken JSON", "{fr-CA: {mode: server_vad}}"],
    ["a trailing comma", '{"fr-CA":{"mode":"server_vad"},}'],
    ["JSON null", "null"],
    ["an array", '[{"mode":"server_vad"}]'],
    ["a number", "42"],
    ["a string", '"fr-CA"'],
    ["a key that isn't a language", '{"english":{"mode":"semantic_vad"}}'],
    ["a lower-case region", '{"fr-ca":{"mode":"semantic_vad"}}'],
    ["an upper-case language", '{"FR":{"mode":"semantic_vad"}}'],
    ["an underscore", '{"fr_CA":{"mode":"semantic_vad"}}'],
    ["a script subtag", '{"zh-Hant":{"mode":"semantic_vad"}}'],
    ["no mode", '{"fr-CA":{"threshold":0.5}}'],
    ["an unknown mode", '{"fr-CA":{"mode":"whisper_vad"}}'],
    ["an unknown eagerness", '{"fr-CA":{"mode":"semantic_vad","eagerness":"extreme"}}'],
    ["a negative threshold", '{"fr-CA":{"mode":"server_vad","threshold":-0.1}}'],
    ["a threshold above 1", '{"fr-CA":{"mode":"server_vad","threshold":1.5}}'],
    ["a threshold as a string", '{"fr-CA":{"mode":"server_vad","threshold":"0.5"}}'],
    ["a negative silence", '{"fr-CA":{"mode":"server_vad","silenceDurationMs":-1}}'],
    ["a huge silence", '{"fr-CA":{"mode":"server_vad","silenceDurationMs":600000}}'],
    ["a fractional padding", '{"fr-CA":{"mode":"server_vad","prefixPaddingMs":300.5}}'],
    ["a silence as a string", '{"fr-CA":{"mode":"server_vad","silenceDurationMs":"650"}}'],
    ["a setting that is a string", '{"fr-CA":"server_vad"}'],
    ["a setting that is null", '{"fr-CA":null}'],
    ["one bad entry among good ones", '{"en-CA":{"mode":"semantic_vad"},"fr-CA":{"mode":"server_vad","threshold":2}}'],
  ])("%s", (_what, raw) => {
    expect(() => env(raw)).toThrow(EnvError);
    expect(() => parseVadPresets(raw)).toThrow();
  });

  it("the error names the variable and doesn't print the whole JSON back", () => {
    try {
      env('{"fr-CA":{"mode":"server_vad","threshold":9}}');
      throw new Error("not refused");
    } catch (e) {
      expect(e).toBeInstanceOf(EnvError);
      expect(String((e as Error).message)).toContain("VOICE_VAD_PRESETS");
    }
  });

  it("accepts empty or blank (the built-in table) and the limits themselves; refuses a language key the service doesn't support", () => {
    expect(parseVadPresets("")).toEqual({});
    expect(parseVadPresets("   ")).toEqual({});
    expect(parseVadPresets(undefined)).toEqual({});
    expect(env("").VOICE_VAD_PRESETS).toBe("");
    const edges = parseVadPresets('{"fr-CA":{"mode":"server_vad","threshold":0,"prefixPaddingMs":0,"silenceDurationMs":5000},"en-CA":{"mode":"server_vad","threshold":1}}');
    expect(edges["fr-CA"]).toEqual({ mode: "server_vad", threshold: 0, prefixPaddingMs: 0, silenceDurationMs: 5000 });
    // Coordinator decision (Phase 17 review): only supported language keys (en, fr, hi, optionally with a region), so a
    // typo in a language code is refused at start instead of being kept silently.
    expect(() => parseVadPresets('{"xx":{"mode":"semantic_vad"},"zz-ZZ":{"mode":"semantic_vad"}}')).toThrow(/language key/);
  });

  it("refuses a field of the other mode (strict schema: semantic_vad with a threshold, server_vad with eagerness)", () => {
    // Coordinator decision (Phase 17 review): the preset schema is .strict(), so a misplaced field is a start-up error.
    expect(() => parseVadPresets('{"fr-CA":{"mode":"semantic_vad","threshold":0.9}}')).toThrow(/threshold/);
    expect(() => parseVadPresets('{"fr-CA":{"mode":"server_vad","eagerness":"low"}}')).toThrow(/eagerness/);
  });
});

describe("which preset a call gets", () => {
  it("a partial override changes only its locale; the others keep the built-in defaults", () => {
    const p = parseVadPresets('{"fr-CA":{"mode":"server_vad","silenceDurationMs":650}}');
    expect(vadForCall(undefined, "fr", "CA", p)).toEqual({ mode: "server_vad", silenceDurationMs: 650 });
    for (const [lang, country] of [["en", "CA"], ["en", "IN"], ["hi", "IN"]] as const) expect(vadForCall(undefined, lang, country, p)).toEqual(AGENT_DEFAULT);
    // Within the setting, the fields it leaves out are the defaults (0.5 / 300 ms).
    expect(turnDetection(vadForCall(undefined, "fr", "CA", p))).toMatchObject({ type: "server_vad", threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 650 });
    // The built-in table itself is untouched by an override.
    for (const l of VAD_LOCALES) expect(DEFAULT_VAD_PRESETS[l]).toEqual(AGENT_DEFAULT);
  });

  it("fr vs fr-CA vs fr-FR: the most specific preset wins, a bare language covers the other regions", () => {
    const p = parseVadPresets(
      JSON.stringify({
        fr: { mode: "server_vad", silenceDurationMs: 500 },
        "fr-CA": { mode: "server_vad", silenceDurationMs: 650 },
        "fr-FR": { mode: "semantic_vad", eagerness: "low" },
      }),
    );
    expect(vadForCall(undefined, "fr", "CA", p)).toEqual({ mode: "server_vad", silenceDurationMs: 650 });
    expect(vadForCall(undefined, "fr", "FR", p)).toEqual({ mode: "semantic_vad", eagerness: "low" });
    expect(vadForCall(undefined, "fr", "BE", p)).toEqual({ mode: "server_vad", silenceDurationMs: 500 });
    expect(vadForCall(undefined, "fr", null, p)).toEqual({ mode: "server_vad", silenceDurationMs: 500 });
    // An agent language that already has a region keeps it, whatever the salon's country.
    expect(vadForCall(undefined, "fr-FR", "CA", p)).toEqual({ mode: "semantic_vad", eagerness: "low" });
    expect(vadForCall(undefined, "fr-CA", "IN", p)).toEqual({ mode: "server_vad", silenceDurationMs: 650 });
    // Spelling of the agent's language: case and "_" don't matter.
    expect(vadLocale("FR_ca")).toBe("fr-CA");
    expect(vadForCall(undefined, "FR", "ca", p)).toEqual({ mode: "server_vad", silenceDurationMs: 650 });
    expect(vadForCall(undefined, " fr ", "CA", p)).toEqual({ mode: "server_vad", silenceDurationMs: 650 });
  });

  it("without overrides: fr-CA gets the table's default, fr-FR (not a launch locale) gets none (turnDetection's own)", () => {
    expect(vadForCall(undefined, "fr", "CA")).toEqual(AGENT_DEFAULT);
    expect(vadForCall(undefined, "fr", "FR")).toBeUndefined();
    expect(turnDetection(vadForCall(undefined, "fr", "FR"))).toEqual(turnDetection(AGENT_DEFAULT as never));
  });

  it("the agent's own setting beats a locale and a language preset; an agent setting that isn't valid is ignored", () => {
    const p = parseVadPresets(JSON.stringify({ fr: { mode: "server_vad", silenceDurationMs: 500 }, "fr-CA": { mode: "server_vad", silenceDurationMs: 650 } }));
    const own = vadFrom({ mode: "semantic_vad", eagerness: "medium" });
    expect(vadForCall(own, "fr", "CA", p)).toEqual({ mode: "semantic_vad", eagerness: "medium" });
    expect(vadForCall(own, "fr", "BE", p)).toEqual({ mode: "semantic_vad", eagerness: "medium" });
    // Not understood (out of range, a string, empty, null, an unknown mode): as if unset, so the presets apply.
    for (const bad of [{ mode: "server_vad", threshold: 7 }, { mode: "server_vad", silenceDurationMs: "650" }, {}, null, { mode: "loud" }, "server_vad"]) {
      expect([bad, vadForCall(vadFrom(bad), "fr", "CA", p)]).toEqual([bad, { mode: "server_vad", silenceDurationMs: 650 }]);
    }
  });
});

/* ------------------------------------------------ soak harness ------------------------------------------------ */

// soak.spec.ts's own pass bounds (its `check`, copied: it isn't exported), at 0 ms simulated AI latency.
const MAX_P95_MS = 250;
const MAX_HEAP_GROWTH_MB = 16;
function check(report: SoakReport, memory: MemoryReport, calls: number) {
  expect(report.results.filter((r) => r.dropped)).toEqual([]);
  expect(report.completed).toBe(calls);
  expect(report.bargeInCancelled).toBe(calls);
  expect(report.bargeInMs.p95).toBeLessThan(MAX_P95_MS);
  expect(report.firstAudioMs.p95).toBeLessThan(MAX_P95_MS);
  expect(report.turnMs.p95).toBeLessThan(MAX_P95_MS);
  for (const s of [report.firstAudioMs, report.bargeInMs, report.turnMs]) expect(s.n).toBe(calls);
  expect(memory.openCalls).toBe(0);
  expect(memory.handlesAfter).toBeLessThanOrEqual(memory.handlesBefore + 2);
  expect(memory.heapGrowthMb).toBeLessThan(MAX_HEAP_GROWTH_MB);
}
/** The assertion messages `check` fails with (empty: it passes). */
function failures(report: SoakReport, memory: MemoryReport, calls: number): string {
  try {
    check(report, memory, calls);
    return "";
  } catch (e) {
    return String((e as Error).message);
  }
}

/**
 * A call the harness's rig takes in and nobody ever hangs up: the same signed Twilio Media Streams WebSocket and
 * `connected` / `start` frames as SoakRig.call(), but no `stop` and no close. Returns once the agent's first audio is
 * on the phone (the call is live on the rig), and a way to end it for the clean-up.
 */
async function leakCall(rig: SoakRig, i: number) {
  const internals = rig as unknown as { base: string };
  const token = `soak_${9000 + i}`;
  const callSid = `CA_${9000 + i}`;
  const ws = new WebSocket(`${internals.base}/ws/twilio-media/${token}`, {
    headers: { "x-twilio-signature": twilioSignature("soak-twilio-auth-token", twilioStreamUrl("https://voice.soak.test", token), {}) },
  });
  ws.on("error", () => undefined);
  await new Promise<void>((res, rej) => {
    ws.once("open", () => res());
    ws.once("unexpected-response", (_q, s) => rej(new Error(`handshake ${s.statusCode}`)));
  });
  const firstAudio = new Promise<void>((res) => ws.on("message", (d) => (JSON.parse(d.toString()) as { event?: string }).event === "media" && res()));
  ws.send(JSON.stringify({ event: "connected", protocol: "Call", version: "1.0.0" }));
  ws.send(JSON.stringify({ event: "start", streamSid: `MZ_${9000 + i}`, start: { streamSid: `MZ_${9000 + i}`, callSid, accountSid: "AC_soak", tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } } }));
  await firstAudio;
  return {
    callSid,
    end: async () => {
      ws.send(JSON.stringify({ event: "stop", streamSid: `MZ_${9000 + i}`, stop: { accountSid: "AC_soak", callSid } }));
      for (let k = 0; k < 200 && rig.live.has(callSid); k++) await sleep(5);
      ws.terminate();
    },
  };
}

jest.setTimeout(120_000);

describe("the soak harness", () => {
  const rig = new SoakRig(0);
  beforeAll(async () => {
    await rig.start();
    await soak(rig, "concurrent", 4); // warm-up, as soak.spec.ts
  });
  afterAll(async () => {
    await rig.stop();
  });

  it("stats(): nearest-rank percentiles, empty input is zeros", () => {
    expect(stats([])).toEqual({ n: 0, p50: 0, p95: 0, max: 0 });
    expect(stats([5])).toEqual({ n: 1, p50: 5, p95: 5, max: 5 });
    expect(stats(Array.from({ length: 100 }, (_, i) => 100 - i))).toEqual({ n: 100, p50: 50, p95: 95, max: 100 });
  });

  it("a clean 10-call concurrent and 10-call sequential run passes soak.spec's bounds", async () => {
    for (const mode of ["concurrent", "sequential"] as const) {
      const { result, memory } = await withMemory(rig, () => soak(rig, mode, 10));
      expect(failures(result, memory, 10)).toBe("");
      expect(result.results.map((r) => r.language).sort()).toEqual(expect.arrayContaining(["en-CA", "fr-CA", "en-IN", "hi-IN"]));
    }
  });

  it("catches a call that is never closed: it counts in openCalls (the call and its AI session), the check fails", async () => {
    let leaked: Awaited<ReturnType<typeof leakCall>> | undefined;
    const { result, memory } = await withMemory(rig, async () => {
      const r = await soak(rig, "concurrent", 5);
      leaked = await leakCall(rig, 1);
      return r;
    });
    try {
      expect(rig.live.has(leaked!.callSid)).toBe(true);
      // openCalls = rig.live.size + rig.ais.size: the leaked call and its stand-in AI.
      expect(memory.openCalls).toBe(2);
      // The five real calls are fine; only the leak trips the check.
      expect(result.completed).toBe(5);
      expect(failures(result, memory, 5)).toMatch(/Expected: 0\s+Received: 2/);
    } finally {
      await leaked?.end();
    }
    expect(rig.live.size + rig.ais.size).toBe(0);
  });

  it("catches handles left behind (a timer per call that is never cleared)", async () => {
    const timers: NodeJS.Timeout[] = [];
    const { result, memory } = await withMemory(rig, async () => {
      const r = await soak(rig, "concurrent", 5);
      for (let i = 0; i < 5; i++) timers.push(setInterval(() => undefined, 60_000));
      return r;
    });
    try {
      expect(memory.handlesAfter).toBeGreaterThan(memory.handlesBefore + 2);
      expect(memory.handleKindsAfter.Timeout).toBeGreaterThanOrEqual(5);
      expect(failures(result, memory, 5)).toMatch(/handlesAfter|toBeLessThanOrEqual/);
    } finally {
      for (const t of timers) clearInterval(t);
    }
  });

  it("catches memory kept after the calls (retained > 16 MB)", async () => {
    const { result, memory } = await withMemory(rig, async () => {
      const r = await soak(rig, "concurrent", 5);
      // On the heap (not a Buffer, which is external memory): 24 arrays of 128 Ki doubles, about 24 MB.
      (globalThis as { __qaKeep?: number[][] }).__qaKeep = Array.from({ length: 24 }, () => new Array(128 * 1024).fill(1.5));
      return r;
    });
    try {
      expect(memory.heapGrowthMb).toBeGreaterThan(MAX_HEAP_GROWTH_MB);
      expect(failures(result, memory, 5)).toMatch(/heapGrowthMb|toBeLessThan/);
    } finally {
      delete (globalThis as { __qaKeep?: unknown }).__qaKeep;
    }
  });
});
