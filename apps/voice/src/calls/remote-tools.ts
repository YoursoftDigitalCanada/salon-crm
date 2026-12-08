// The call's tools, run by the API (PLAN.md review log #75): the model is shown the salon's call tools
// (@salon/ai-tools callTools, the same definitions the API runs), and each call the model makes is sent to
// POST /api/v1/internal/voice/tools with the shared VOICE_INTERNAL_TOKEN. The API finds the salon and the caller from
// the call itself, checks the arguments, runs the tool through the same code as the WhatsApp bot and saves the run.
// Like ToolRegistry.run, this never throws: a failed request answers { success: false } so the agent can say so.
import { type AiToolDefinition, type CallPort, callTools, ToolRegistry, type ToolResult } from "@salon/ai-tools";

/** What a call needs from its tools (ToolRegistry has both). */
export interface CallToolSet {
  forModel(): AiToolDefinition[];
  run(name: string, args: unknown, ctx: unknown): Promise<ToolResult>;
}

export interface RemoteToolsOptions {
  /** The API's internal address (http://api:4000). */
  apiUrl: string;
  token: string;
  tenantId: string;
  callId: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const UNUSED = new Proxy({} as CallPort, {
  get() {
    throw new Error("The call's tools run in the API.");
  },
});

/** The call tools' definitions, as the model is shown them (no port: they are never run here). */
export function callToolDefinitions(): AiToolDefinition[] {
  return new ToolRegistry<unknown>(callTools(UNUSED)).forModel();
}

export function remoteCallTools(o: RemoteToolsOptions): CallToolSet {
  const defs = callToolDefinitions();
  const names = new Set(defs.map((d) => d.name));
  const url = `${o.apiUrl.replace(/\/$/, "")}/api/v1/internal/voice/tools`;
  const doFetch = o.fetch ?? fetch;
  return {
    forModel: () => defs,
    async run(name, args) {
      if (!names.has(name)) return { success: false, message: "Tool is not registered." };
      try {
        const res = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${o.token}` },
          body: JSON.stringify({ tenantId: o.tenantId, callId: o.callId, tool: name, args: args && typeof args === "object" && !Array.isArray(args) ? args : {} }),
          // Longer than the API's own limit for a tool (12 s, voice-tools.service.ts), so a slow booking the API still
          // finishes is never reported to the AI as unavailable (and booked twice).
          signal: AbortSignal.timeout(o.timeoutMs ?? 20_000),
        });
        if (!res.ok) return { success: false, message: "The tool is temporarily unavailable. Continue the conversation." };
        const body = (await res.json()) as Partial<ToolResult>;
        if (typeof body.success !== "boolean" || typeof body.message !== "string") return { success: false, message: "The tool is temporarily unavailable. Continue the conversation." };
        return { success: body.success, message: body.message, ...(body.data !== undefined ? { data: body.data } : {}) };
      } catch {
        return { success: false, message: "The tool is temporarily unavailable. Continue the conversation." };
      }
    },
  };
}
