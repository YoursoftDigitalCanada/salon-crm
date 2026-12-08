// A text answer with tools from OpenAI's Responses API (POST /v1/responses), copied from ai-agent-platform's
// openai/openai.provider.ts (generateResponse): send the conversation, run every function call the model asks for,
// send the outputs back with the calls, and repeat until it answers in words. Shapes as OpenAI's API reference gives
// them (read 2026-12-08): input messages with string content and role user / assistant; `function_call` items
// ({ call_id, name, arguments: a JSON string }); `function_call_output` items ({ call_id, output: a JSON string });
// top-level `instructions`. The words are read from the output's message items (`output_text` when present).
// One change from the agent: up to 5 rounds instead of 3, because booking takes several steps (services, times, book).
import type { AiToolDefinition, ToolResult } from "./registry";

export type AiFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface GenerateInput {
  fetch: AiFetch;
  apiKey: string;
  model: string;
  instructions: string;
  messages: ChatTurn[];
  tools: AiToolDefinition[];
  runTool: (name: string, args: unknown) => Promise<ToolResult>;
  timeoutMs?: number;
  /** A stable, anonymous id for the end user (OpenAI's abuse monitoring). */
  user?: string;
  baseUrl?: string;
}

export interface GenerateResult {
  content: string;
  model: string;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  toolCalls: Array<{ name: string; success: boolean }>;
}

interface ResponsesBody {
  id?: string;
  model?: string;
  output_text?: string;
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
  output?: Array<{ id?: string; type?: string; call_id?: string; name?: string; arguments?: string; content?: Array<{ type?: string; text?: string }> }>;
}

export class AiUnavailableError extends Error {}

export const MAX_TOOL_ROUNDS = 5;

export async function generate(i: GenerateInput): Promise<GenerateResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), i.timeoutMs ?? 30_000);
  const base = i.messages.map((m) => ({ role: m.role, content: m.content }));
  const calls: GenerateResult["toolCalls"] = [];
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let body: ResponsesBody | null = null;
  let input: unknown[] = base;
  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      body = await create(i, input, controller.signal);
      usage.inputTokens += body.usage?.input_tokens ?? 0;
      usage.outputTokens += body.usage?.output_tokens ?? 0;
      usage.totalTokens += body.usage?.total_tokens ?? 0;
      const fnCalls = (body.output ?? []).filter((o) => o.type === "function_call" && o.call_id && o.name);
      if (!fnCalls.length) break;
      const outputs = [];
      // One at a time: a booking must not race a second one in the same answer.
      for (const c of fnCalls) {
        const result = await i.runTool(c.name!, parseArgs(c.arguments));
        calls.push({ name: c.name!, success: result.success });
        outputs.push({ type: "function_call_output", call_id: c.call_id, output: JSON.stringify({ success: result.success, message: result.message, data: result.data ?? null }) });
      }
      // Everything the model gave back goes with the outputs (its reasoning items belong with the calls).
      input = [...input, ...(body.output ?? []), ...outputs];
    }
  } catch (error) {
    if (error instanceof AiUnavailableError) throw error;
    throw new AiUnavailableError(error instanceof Error && error.name === "AbortError" ? "AI service timed out." : "AI service is unreachable.");
  } finally {
    clearTimeout(timeout);
  }
  const content = body ? (body.output_text ?? outputText(body)) : null;
  if (!body || !content) throw new AiUnavailableError("AI response was empty.");
  return { content, model: body.model ?? i.model, usage, toolCalls: calls };
}

async function create(i: GenerateInput, input: unknown[], signal: AbortSignal): Promise<ResponsesBody> {
  const res = await i.fetch(`${(i.baseUrl ?? "https://api.openai.com").replace(/\/$/, "")}/v1/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${i.apiKey}`, "content-type": "application/json" },
    signal,
    body: JSON.stringify({ model: i.model, instructions: i.instructions, input, ...(i.user ? { user: i.user } : {}), ...(i.tools.length ? { tools: i.tools, parallel_tool_calls: true } : {}) }),
  });
  if (!res.ok) throw new AiUnavailableError(statusMessage(res.status));
  return (await res.json()) as ResponsesBody;
}

function outputText(body: ResponsesBody): string | null {
  const text = (body.output ?? [])
    .filter((o) => o.type === "message")
    .flatMap((o) => o.content ?? [])
    .map((c) => c.text)
    .filter(Boolean)
    .join("\n")
    .trim();
  return text || null;
}

function parseArgs(value: string | undefined): unknown {
  if (!value) return {};
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function statusMessage(status: number) {
  if (status === 401 || status === 403) return "AI service credentials are not configured correctly.";
  if (status === 429) return "AI service is temporarily rate limited.";
  if (status >= 500) return "AI service is temporarily unavailable.";
  return "AI response generation failed.";
}
