// A voice note to text with OpenAI's transcription endpoint (POST /v1/audio/transcriptions), copied from
// ai-agent-platform's openai/openai.provider.ts (`transcribeAudio`): a multipart form with the file, the model (its
// default `gpt-4o-transcribe-diarize`), `response_format: diarized_json` and `chunking_strategy: auto`, an optional
// language; the words are `text`, or the segments joined. The agent read a file from disk; here the bytes come from
// WhatsApp (PLAN.md review log #63). Same error words as the text loop.
import { AiUnavailableError } from "./responses";

export type TranscribeFetch = (url: string, init: { method: string; headers: Record<string, string>; body: FormData; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface TranscribeInput {
  fetch: TranscribeFetch;
  apiKey: string;
  model: string;
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
  language?: string;
  timeoutMs?: number;
  baseUrl?: string;
}

export async function transcribe(i: TranscribeInput): Promise<{ text: string; model: string; language?: string; durationSeconds?: number }> {
  const controller = new AbortController();
  // As the agent: at least two minutes, audio takes longer than text.
  const timeout = setTimeout(() => controller.abort(), Math.max(i.timeoutMs ?? 30_000, 120_000));
  const form = new FormData();
  form.set("file", new Blob([i.bytes.slice().buffer], { type: i.mimeType }), i.fileName);
  form.set("model", i.model);
  form.set("response_format", "diarized_json");
  form.set("chunking_strategy", "auto");
  if (i.language) form.set("language", i.language);
  let res;
  try {
    res = await i.fetch(`${(i.baseUrl ?? "https://api.openai.com").replace(/\/$/, "")}/v1/audio/transcriptions`, { method: "POST", headers: { authorization: `Bearer ${i.apiKey}` }, body: form, signal: controller.signal });
  } catch (error) {
    throw new AiUnavailableError(error instanceof Error && error.name === "AbortError" ? "AI service timed out." : "AI service is unreachable.");
  } finally {
    clearTimeout(timeout);
  }
  if (!res.ok) throw new AiUnavailableError(res.status === 401 || res.status === 403 ? "AI service credentials are not configured correctly." : res.status === 429 ? "AI service is temporarily rate limited." : res.status >= 500 ? "AI service is temporarily unavailable." : "AI transcription failed.");
  const body = (await res.json()) as { text?: string; language?: string; duration?: number; segments?: Array<{ text?: string }> };
  const text = body.text?.trim() || (body.segments ?? []).map((s) => s.text?.trim()).filter(Boolean).join(" ");
  if (!text) throw new AiUnavailableError("AI transcription was empty.");
  return { text, model: i.model, language: body.language, durationSeconds: body.duration ? Math.round(body.duration) : undefined };
}
