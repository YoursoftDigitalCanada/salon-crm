// Turn detection (VAD and turn-taking) per call language (PLAN.md Phase 17: "VAD tuning for Canadian English/French
// (Indian English/Hindi for the India launch)"). Which settings a call uses, first match wins:
//   1. the agent's own (agents.vad_config, the AI Agent page), when set and valid (receptionist.ts vadFrom);
//   2. VOICE_VAD_PRESETS (env.ts), a JSON object keyed by locale ("fr-CA") or bare language ("fr");
//   3. the built-in table below, keyed by locale: the agent's language + the salon's country (en + CA → en-CA);
//   4. nothing: turnDetection's defaults (call.ts), the agent repo's: semantic_vad, eagerness "high".
// The built-in values are copied from ai-agent-platform (apps/api/src/config/env.schema.ts REALTIME_VAD_*, and
// realtime.gateway.ts buildTurnDetection): semantic_vad with eagerness "high"; with server_vad, threshold 0.5,
// prefix padding 300 ms, silence 400 ms. That repo has one global setting and no per-language values, and its QA audit
// (docs/realtime-voice-qa-audit-2026-06-18.md, "Remaining risks" 2) says semantic VAD still needs a real acoustic corpus.
// So every locale starts on the same values; per-language changes are to be confirmed by the live 50-call soak
// (GO_LIVE.md §4 step 6), and go in VOICE_VAD_PRESETS without a release.
import { z } from "zod";
import type { CallSetup } from "./call";

export type Vad = NonNullable<CallSetup["vad"]>;

/**
 * The same shape as the agent's vad_config (receptionist.ts vadSchema; the API's agent-schema.ts vadConfigSchema), but
 * strict (Phase 17 review): a key that isn't this mode's (a typo, snake_case `silence_duration_ms`, or `eagerness` on
 * server_vad) is refused at start rather than silently ignored.
 */
export const vadSettingSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("semantic_vad"),
      eagerness: z.enum(["low", "medium", "high", "auto"]).optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal("server_vad"),
      threshold: z.number().min(0).max(1).optional(),
      prefixPaddingMs: z.number().int().min(0).max(5000).optional(),
      silenceDurationMs: z.number().int().min(0).max(5000).optional(),
    })
    .strict(),
]);

/**
 * The languages a preset may name (the launch's: English and French in Canada, English and Hindi in India), bare or
 * with any ISO 3166 two-letter region ("fr", "fr-CA", "en-US"): a call's locale is its agent's language plus the salon's
 * country (vadLocale), so a region outside the launch table is still a real locale. Anything else ("english", "es",
 * "fr_CA", "fr-ca") is refused at start.
 */
export const VAD_LANGUAGES = ["en", "fr", "hi"] as const;
const PRESET_KEY = new RegExp(`^(${VAD_LANGUAGES.join("|")})(-[A-Z]{2})?$`);

/** The launch locales: Canada (English, French), India (English, Hindi). */
export const VAD_LOCALES = ["en-CA", "fr-CA", "en-IN", "hi-IN"] as const;
export type VadLocale = (typeof VAD_LOCALES)[number];

/** The agent repo's defaults, for every launch locale (see the header). */
const AGENT_DEFAULT: Vad = { mode: "semantic_vad", eagerness: "high" };
export const DEFAULT_VAD_PRESETS: Readonly<Record<VadLocale, Vad>> = {
  "en-CA": AGENT_DEFAULT,
  "fr-CA": AGENT_DEFAULT,
  "en-IN": AGENT_DEFAULT,
  "hi-IN": AGENT_DEFAULT,
};

export type VadPresets = Readonly<Record<string, Vad>>;

/** "fr" + "ca" → "fr-CA"; a language already with a region keeps it ("hi-IN"). */
export function vadLocale(language: string, country?: string | null): string {
  const [lang = "en", region] = language.trim().split(/[-_]/);
  const r = region ?? country ?? "";
  return r ? `${lang.toLowerCase()}-${r.toUpperCase()}` : lang.toLowerCase();
}

const presetsSchema = z.record(
  z.string().regex(PRESET_KEY, `a language key is ${VAD_LANGUAGES.join(", ")}, optionally with a region (fr-CA)`),
  vadSettingSchema,
);

/** Each problem as "path: message", e.g. `fr-CA.silence_duration_ms: Unrecognized key…` (Phase 17 review: readable at start). */
export function vadPresetIssues(error: z.ZodError): string {
  return error.issues
    .map((i) => {
      const keys = i.code === z.ZodIssueCode.unrecognized_keys ? i.keys : [];
      const path = [...i.path.map(String), ...(keys.length === 1 ? keys : [])].join(".") || "(top level)";
      return `${path}: ${i.message}`;
    })
    .join("; ");
}

/** Parses VOICE_VAD_PRESETS: a JSON object of locale (or language) → setting. Throws, naming every problem, on anything else. */
export function parseVadPresets(raw: string | undefined): VadPresets {
  if (!raw || !raw.trim()) return {};
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new Error(`not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  const r = presetsSchema.safeParse(json);
  if (!r.success) throw new Error(vadPresetIssues(r.error));
  return r.data;
}

/** The settings for a call (see the header for the order). undefined: turnDetection's defaults. */
export function vadForCall(
  agentVad: Vad | undefined,
  language: string,
  country?: string | null,
  overrides: VadPresets = {},
): Vad | undefined {
  if (agentVad) return agentVad;
  const locale = vadLocale(language, country);
  const lang = locale.split("-")[0] ?? "en";
  return (
    overrides[locale] ?? overrides[lang] ?? (DEFAULT_VAD_PRESETS as Record<string, Vad>)[locale]
  );
}
