// What the AI Agent page may save on a receptionist (Phase 13; PLAN.md §2O "AI Agent page: voice, persona, greeting,
// language, business hours behaviour, transfer number, which tools are enabled"). The rules are ai-agent-platform's
// where it has them (agent/dto/agent.dto.ts: name at most 100, a voice from its six, the instructions at least 20
// characters) and the voice service's where it reads them (apps/voice receptionist.ts: the turn-taking settings'
// shape, vadSchema; the realtime voices mapRealtimeVoice understands). Languages are the dashboard's own languages
// (the agent's list was its own locales); after-hours behaviour, statuses and the tool names are ours (see the Phase 13
// decisions).
import { callTools, SEARCH_KNOWLEDGE } from "@salon/ai-tools";
import { e164Schema } from "@salon/shared";
import { z } from "zod";

/** The agent's voices (agent.dto.ts), as the voice service maps them onto the realtime model's. */
export const AGENT_VOICES = ["alloy", "echo", "fable", "onyx", "nova", "shimmer"] as const;
/** English and Hindi (PLAN.md §2O) and the dashboard's other languages. */
export const AGENT_LANGUAGES = ["en", "hi", "es", "fr", "pt", "it"] as const;
export const AGENT_STATUSES = ["draft", "live", "paused"] as const;
/** After hours the receptionist either answers as usual (books, answers questions) or only takes a message. */
export const AFTER_HOURS_MODES = ["answer", "take_message"] as const;

/** Every tool a call can use (packages/ai-tools callTools, and the knowledge search). */
export const AGENT_TOOLS: readonly string[] = [...callTools({} as Parameters<typeof callTools>[0]).map((t) => t.name), SEARCH_KNOWLEDGE];

/** The voice service's vadSchema (apps/voice/src/calls/receptionist.ts), or {} for its defaults. */
export const vadConfigSchema = z.union([
  z.object({ mode: z.literal("semantic_vad"), eagerness: z.enum(["low", "medium", "high", "auto"]).optional() }).strict(),
  z
    .object({
      mode: z.literal("server_vad"),
      threshold: z.number().min(0).max(1).optional(),
      prefixPaddingMs: z.number().int().min(0).max(5000).optional(),
      silenceDurationMs: z.number().int().min(0).max(5000).optional(),
    })
    .strict(),
  z.object({}).strict(),
]);

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `At most ${max} characters`)
    .transform((v) => v || null)
    .nullable();

const fields = {
  name: z.string().trim().min(1, "Enter a name").max(100, "At most 100 characters"),
  voice: z.enum(AGENT_VOICES, { message: "Pick a voice" }),
  language: z.enum(AGENT_LANGUAGES, { message: "Pick a language" }),
  greeting: text(500),
  persona: z
    .string()
    .trim()
    .max(8000, "At most 8000 characters")
    .refine((v) => v === "" || v.length >= 20, "Write at least 20 characters, or leave it empty for the standard instructions")
    .transform((v) => v || null)
    .nullable(),
  transferNumber: z.union([e164Schema, z.literal("").transform(() => null)]).nullable(),
  afterHoursMode: z.enum(AFTER_HOURS_MODES, { message: "Pick what happens after hours" }).nullable(),
  enabledTools: z
    .array(z.string().refine((v) => AGENT_TOOLS.includes(v), "Not a tool the receptionist has"))
    .max(AGENT_TOOLS.length)
    .transform((v) => [...new Set(v)]),
  vadConfig: vadConfigSchema,
  status: z.enum(AGENT_STATUSES, { message: "Pick a status" }),
  /** Hours after an unanswered WhatsApp reminder that the receptionist calls instead (Dev A's wa.reminder.escalate); null: never. */
  reminderCallAfterHours: z.number().int("Whole hours").min(1, "At least 1 hour").max(72, "At most 72 hours").nullable(),
};

export const agentCreateSchema = z.object({ ...fields, voice: fields.voice.default("alloy"), language: fields.language.default("en"), status: fields.status.default("draft") }).partial({
  greeting: true,
  persona: true,
  transferNumber: true,
  afterHoursMode: true,
  enabledTools: true,
  vadConfig: true,
  reminderCallAfterHours: true,
});
export const agentUpdateSchema = z
  .object(fields)
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type AgentCreate = z.infer<typeof agentCreateSchema>;
export type AgentUpdate = z.infer<typeof agentUpdateSchema>;
