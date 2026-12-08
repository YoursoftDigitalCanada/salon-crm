// The tool registry the WhatsApp bot (Phase 11) and the voice agent (Phase 12) share (PLAN.md §2B "tool: port the
// framework, rewrite the tools"; review log #62). Copied from ai-agent-platform's `tool` module (tool.types.ts,
// tool-registry.service.ts, tool-validation.service.ts, tool-executor.service.ts) without NestJS or its database:
// each tool has a zod schema that checks what the model sends and a JSON schema the model is shown; a call is checked,
// run with a time limit and always answers { success, message, data } (a bad or failed call too, so the model can
// say so). Saving and auditing each run is the caller's (`onRun`).
import { ZodError, type ZodType } from "zod";

export interface ToolJsonSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolResult {
  success: boolean;
  message: string;
  data?: unknown;
}

export interface ToolDefinition<TInput = unknown, TCtx = unknown> {
  name: string;
  description: string;
  schema: ZodType<TInput>;
  jsonSchema: ToolJsonSchema;
  execute(input: TInput, ctx: TCtx): Promise<ToolResult>;
}

/** A tool as the OpenAI Responses API takes it (`tools` of POST /v1/responses). */
export interface AiToolDefinition {
  type: "function";
  name: string;
  description: string;
  parameters: ToolJsonSchema;
}

/** One finished call, for the caller to keep (tool_executions). */
export interface ToolRun {
  name: string;
  input: unknown;
  result: ToolResult;
  status: "completed" | "failed";
  latencyMs: number;
}

export function objectSchema(properties: ToolJsonSchema["properties"], required: string[]): ToolJsonSchema {
  return { type: "object", properties, required, additionalProperties: false };
}

export class ToolRegistry<TCtx> {
  private readonly tools = new Map<string, ToolDefinition<unknown, TCtx>>();

  constructor(
    tools: ToolDefinition<any, TCtx>[], // eslint-disable-line @typescript-eslint/no-explicit-any -- each tool has its own input type
    private readonly opts: { timeoutMs?: number; onRun?: (run: ToolRun) => Promise<void> | void } = {},
  ) {
    for (const t of tools) this.tools.set(t.name, t as ToolDefinition<unknown, TCtx>);
  }

  names() {
    return [...this.tools.keys()];
  }

  forModel(): AiToolDefinition[] {
    return [...this.tools.values()].map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.jsonSchema }));
  }

  /** Checks and runs one call. Never throws. */
  async run(name: string, input: unknown, ctx: TCtx): Promise<ToolResult> {
    const started = Date.now();
    const tool = this.tools.get(name);
    let result: ToolResult;
    let status: ToolRun["status"] = "completed";
    if (!tool) {
      result = { success: false, message: "Tool is not registered." };
      status = "failed";
    } else {
      try {
        const parsed = tool.schema.parse(input);
        result = await runWithTimeout(tool.execute(parsed, ctx), this.opts.timeoutMs ?? 10_000);
      } catch (error) {
        status = "failed";
        result = {
          success: false,
          message: error instanceof ZodError ? `Invalid tool input: ${error.issues[0]?.path.join(".") || "input"}: ${error.issues[0]?.message ?? "schema failed"}` : error instanceof Error ? error.message : "Tool execution failed.",
        };
      }
    }
    try {
      await this.opts.onRun?.({ name, input, result, status, latencyMs: Date.now() - started });
    } catch {
      // Keeping the record must not change the answer.
    }
    return result;
  }
}

function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Tool execution timed out after ${timeoutMs}ms.`)), timeoutMs);
    promise
      .then(resolve)
      .catch(reject)
      .finally(() => clearTimeout(timeout));
  });
}
