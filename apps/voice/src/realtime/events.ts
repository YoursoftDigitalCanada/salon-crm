// OpenAI Realtime events as the voice agent reads them, and small helpers. Copied from ai-agent-platform (commit
// 00bfc6a) apps/api/src/modules/realtime/realtime.types.ts (OpenAiRealtimeEvent) and realtime-event-processor.ts
// (pcmuDurationMs, isBenignCancellationError, isActiveResponseConflict, parseToolArguments); PLAN.md review log #74.

export interface OpenAiRealtimeEvent {
  type: string;
  session?: { id?: string };
  delta?: string;
  transcript?: string;
  item?: { id?: string; type?: string; role?: string; call_id?: string; name?: string; arguments?: string };
  call_id?: string;
  name?: string;
  arguments?: string;
  response?: { id?: string; usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number } };
  error?: { message?: string; type?: string; code?: string };
  audio_start_ms?: number;
  audio_end_ms?: number;
}

/** Twilio's (and the agent's) audio is 8 kHz G.711 µ-law: one byte per sample. */
export function pcmuDurationMs(base64Payload: string): number {
  return (Buffer.byteLength(base64Payload, "base64") / 8_000) * 1_000;
}

export function isBenignCancellationError(reason: string): boolean {
  const n = reason.toLowerCase();
  return n.includes("cancellation failed") && n.includes("no active response");
}

export function isActiveResponseConflict(reason: string): boolean {
  const n = reason.toLowerCase();
  return n.includes("active response") && n.includes("wait until the response is finished");
}

export function parseToolArguments(value: string | undefined): unknown {
  if (!value) return {};
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}
