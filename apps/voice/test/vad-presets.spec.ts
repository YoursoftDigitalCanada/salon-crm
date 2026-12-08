// Phase 17: turn detection per call language (realtime/vad-presets.ts). The agent's own setting wins, then
// VOICE_VAD_PRESETS by locale and then by language, then the built-in table (the agent repo's defaults for en-CA,
// fr-CA, en-IN and hi-IN), then turnDetection's defaults. Plus the wiring: env.ts validates the JSON, and a call
// started by the receptionist sends the locale's settings to the realtime session (Urban Edge is in Canada, Glow
// Studio in India; packages/db seed).
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import type { ToolResult } from "@salon/ai-tools";
import { EnvError } from "@salon/server-kit";
import type { CallContext } from "../src/calls/incoming-calls";
import { receptionistStarter } from "../src/calls/receptionist";
import { readEnv } from "../src/env";
import { turnDetection } from "../src/realtime/call";
import { FakeRealtime } from "../src/realtime/fake-realtime";
import {
  DEFAULT_VAD_PRESETS,
  parseVadPresets,
  VAD_LOCALES,
  vadForCall,
  vadLocale,
} from "../src/realtime/vad-presets";

describe("VAD presets per language", () => {
  it("names the call's locale from the agent's language and the salon's country", () => {
    expect(vadLocale("en", "CA")).toBe("en-CA");
    expect(vadLocale("fr", "ca")).toBe("fr-CA");
    expect(vadLocale("hi", "IN")).toBe("hi-IN");
    expect(vadLocale("hi-IN", "CA")).toBe("hi-IN");
    expect(vadLocale("en", null)).toBe("en");
  });

  it("has a default for each launch locale: the agent repo's (semantic_vad, eagerness high), same as no setting", () => {
    expect([...VAD_LOCALES]).toEqual(["en-CA", "fr-CA", "en-IN", "hi-IN"]);
    for (const l of VAD_LOCALES) {
      expect(DEFAULT_VAD_PRESETS[l]).toEqual({ mode: "semantic_vad", eagerness: "high" });
      expect(turnDetection(DEFAULT_VAD_PRESETS[l])).toEqual(turnDetection(undefined));
    }
  });

  it("uses the agent's own setting first, then VOICE_VAD_PRESETS by locale, then by language, then the table", () => {
    const presets = parseVadPresets(
      JSON.stringify({
        "fr-CA": { mode: "server_vad", silenceDurationMs: 650 },
        hi: { mode: "semantic_vad", eagerness: "low" },
      }),
    );
    expect(vadForCall({ mode: "server_vad", threshold: 0.7 }, "fr", "CA", presets)).toEqual({
      mode: "server_vad",
      threshold: 0.7,
    });
    expect(vadForCall(undefined, "fr", "CA", presets)).toEqual({
      mode: "server_vad",
      silenceDurationMs: 650,
    });
    expect(vadForCall(undefined, "hi", "IN", presets)).toEqual({
      mode: "semantic_vad",
      eagerness: "low",
    });
    expect(vadForCall(undefined, "en", "CA", presets)).toEqual({
      mode: "semantic_vad",
      eagerness: "high",
    });
    // A language outside the launch table: the defaults.
    expect(vadForCall(undefined, "es", "MX", presets)).toBeUndefined();
  });

  it("refuses VOICE_VAD_PRESETS that isn't a valid setting per locale", () => {
    const base = {
      DATABASE_URL: "postgresql://localhost:5432/x",
      REDIS_URL: "redis://localhost:6379",
    };
    expect(readEnv(base).VOICE_VAD_PRESETS).toBe("");
    expect(
      readEnv({ ...base, VOICE_VAD_PRESETS: '{"en-CA":{"mode":"server_vad","threshold":0.6}}' })
        .VOICE_VAD_PRESETS,
    ).toContain("en-CA");
    expect(() => readEnv({ ...base, VOICE_VAD_PRESETS: "not json" })).toThrow(EnvError);
    expect(() =>
      readEnv({ ...base, VOICE_VAD_PRESETS: '{"en-CA":{"mode":"server_vad","threshold":7}}' }),
    ).toThrow(EnvError);
    expect(() =>
      readEnv({ ...base, VOICE_VAD_PRESETS: '{"english":{"mode":"semantic_vad"}}' }),
    ).toThrow(EnvError);
  });
});

describe("VOICE_VAD_PRESETS is checked strictly at start (Phase 17 review items 7, 8; QA D)", () => {
  const base = { DATABASE_URL: "postgresql://localhost:5432/x", REDIS_URL: "redis://localhost:6379" };
  const startError = (presets: unknown) => {
    try {
      readEnv({ ...base, VOICE_VAD_PRESETS: typeof presets === "string" ? presets : JSON.stringify(presets) });
    } catch (e) {
      expect(e).toBeInstanceOf(EnvError);
      return (e as EnvError).issues.join("\n");
    }
    throw new Error("expected the presets to be refused");
  };

  it("refuses a misspelled or snake_case key, naming the locale and the key", () => {
    const snake = startError({ "fr-CA": { mode: "server_vad", silence_duration_ms: 600 } });
    expect(snake).toContain("VOICE_VAD_PRESETS: fr-CA.silence_duration_ms: Unrecognized key");
    expect(startError({ "en-CA": { mode: "semantic_vad", eagernes: "low" } })).toContain("en-CA.eagernes: Unrecognized key");
  });

  it("refuses a field of the other mode", () => {
    expect(startError({ "en-CA": { mode: "server_vad", eagerness: "low" } })).toContain("en-CA.eagerness: Unrecognized key");
    expect(startError({ "hi-IN": { mode: "semantic_vad", threshold: 0.4 } })).toContain("hi-IN.threshold: Unrecognized key");
    expect(startError({ fr: { mode: "push_to_talk" } })).toContain("fr.mode:");
  });

  it("takes only en, fr or hi, bare or with a two-letter region", () => {
    for (const key of ["en", "fr", "hi", "en-CA", "fr-CA", "en-IN", "hi-IN", "en-US"])
      expect(parseVadPresets(JSON.stringify({ [key]: { mode: "semantic_vad" } }))).toHaveProperty(key);
    for (const key of ["es", "es-MX", "english", "fr_CA", "fr-ca", "FR-CA", "fr-CAN", ""]) {
      const msg = startError({ [key]: { mode: "semantic_vad" } });
      expect(msg).toContain("a language key is en, fr, hi, optionally with a region (fr-CA)");
    }
  });

  it("lists every problem with its path, in one start-up error", () => {
    const msg = startError({
      "fr-CA": { mode: "server_vad", threshold: 7, silence_duration_ms: 600 },
      "en-IN": { mode: "semantic_vad", eagerness: "sometimes" },
    });
    expect(msg).toContain("fr-CA.threshold:");
    expect(msg).toContain("fr-CA.silence_duration_ms: Unrecognized key");
    expect(msg).toContain("en-IN.eagerness:");
    expect(startError("{not json")).toContain("VOICE_VAD_PRESETS: not valid JSON");
    expect(startError("[]")).toContain("(top level):");
  });
});

describe("a receptionist call uses its language's turn detection", () => {
  let prisma: PrismaClient;
  beforeAll(() => {
    prisma = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 2 });
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  const ctx = (tenantId: string, language: string, vadConfig: unknown): CallContext => ({
    tenantId,
    callId: "44444444-4444-4444-8444-444444444444",
    provider: "twilio",
    callerE164: "+15145550999",
    calledE164: "+15145550190",
    providerCallSid: "CA999",
    agent: {
      id: "a",
      name: "Maya",
      voice: "nova",
      language,
      persona: null,
      greeting: null,
      enabledTools: [],
      transferNumber: null,
      vadConfig,
    },
    finish: async () => undefined,
  });

  async function turnDetectionOf(c: CallContext, presets?: Record<string, unknown>) {
    const ai = new FakeRealtime([{ say: "Bonjour" }]);
    const tools = {
      forModel: () => [],
      run: async (): Promise<ToolResult> => ({ success: true, message: "" }),
    };
    const call = await receptionistStarter({
      prisma,
      connector: () => ai.connector,
      tools: () => tools,
      vadPresets: presets ? parseVadPresets(JSON.stringify(presets)) : undefined,
    })(c, {
      play: () => true,
      clear: () => undefined,
      hangUp: () => undefined,
    });
    await ai.idle();
    await call.stop("caller_hung_up");
    return (
      ai.of("session.update")[0] as {
        session: { audio: { input: { turn_detection: Record<string, unknown> } } };
      }
    ).session.audio.input.turn_detection;
  }

  it("French in a Canadian salon gets fr-CA's; Hindi in an Indian salon gets hi-IN's; the agent's own setting wins", async () => {
    const presets = {
      "fr-CA": { mode: "server_vad", silenceDurationMs: 650 },
      "hi-IN": { mode: "semantic_vad", eagerness: "medium" },
    };
    expect(await turnDetectionOf(ctx(DEMO.urban.id, "fr", {}), presets)).toEqual({
      type: "server_vad",
      threshold: 0.5,
      prefix_padding_ms: 300,
      silence_duration_ms: 650,
      create_response: true,
      interrupt_response: true,
    });
    expect(await turnDetectionOf(ctx(DEMO.glow.id, "hi", {}), presets)).toMatchObject({
      type: "semantic_vad",
      eagerness: "medium",
    });
    // English in Canada: the built-in table.
    expect(await turnDetectionOf(ctx(DEMO.urban.id, "en", {}), presets)).toMatchObject({
      type: "semantic_vad",
      eagerness: "high",
    });
    expect(
      await turnDetectionOf(
        ctx(DEMO.urban.id, "fr", { mode: "semantic_vad", eagerness: "low" }),
        presets,
      ),
    ).toMatchObject({ type: "semantic_vad", eagerness: "low" });
  });
});
