import { AiUnavailableError, generate, type AiFetch, MAX_TOOL_ROUNDS } from "../src";

/** Plays the Responses API: answers in turn, keeping each request. */
function api(answers: Array<{ status?: number; body?: unknown }>) {
  const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, any> }> = []; // eslint-disable-line @typescript-eslint/no-explicit-any -- request bodies
  const fetch: AiFetch = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const a = answers.shift() ?? { body: { output: [{ type: "message", content: [{ type: "output_text", text: "fallback" }] }] } };
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body };
  };
  return { fetch, seen };
}
const base = { apiKey: "sk-test", model: "gpt-5.2", instructions: "Be brief.", tools: [{ type: "function" as const, name: "list_services", description: "d", parameters: { type: "object" as const, properties: {} } }] };

describe("generate (OpenAI Responses API)", () => {
  it("runs the tools the model asks for, sends their outputs back with its items, and returns its words", async () => {
    const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "list_services", arguments: "{}" };
    const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
    const { fetch, seen } = api([
      { body: { output: [reasoning, call], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
      { body: { model: "gpt-5.2-x", output: [{ type: "message", content: [{ type: "output_text", text: "A cut is $40." }] }], usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 } } },
    ]);
    const runs: unknown[] = [];
    const r = await generate({ ...base, fetch, messages: [{ role: "user", content: "how much is a cut" }], runTool: async (name, args) => (runs.push([name, args]), { success: true, message: "1 service", data: { cut: "40" } }) });
    expect(r).toEqual({ content: "A cut is $40.", model: "gpt-5.2-x", usage: { inputTokens: 30, outputTokens: 7, totalTokens: 37 }, toolCalls: [{ name: "list_services", success: true }] });
    expect(runs).toEqual([["list_services", {}]]);
    expect(seen[0]!.url).toBe("https://api.openai.com/v1/responses");
    expect(seen[0]!.headers.authorization).toBe("Bearer sk-test");
    expect(seen[0]!.body).toMatchObject({ model: "gpt-5.2", instructions: "Be brief.", input: [{ role: "user", content: "how much is a cut" }], tools: base.tools, parallel_tool_calls: true });
    expect(seen[1]!.body.input).toEqual([
      { role: "user", content: "how much is a cut" },
      reasoning,
      call,
      { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ success: true, message: "1 service", data: { cut: "40" } }) },
    ]);
  });

  it("takes output_text when the API gives it; bad arguments reach the tool as {}", async () => {
    const { fetch } = api([{ body: { output: [{ type: "function_call", call_id: "c", name: "list_services", arguments: "{oops" }] } }, { body: { output_text: "Done", output: [] } }]);
    const args: unknown[] = [];
    expect((await generate({ ...base, fetch, messages: [], runTool: async (_n, a) => (args.push(a), { success: true, message: "" }) })).content).toBe("Done");
    expect(args).toEqual([{}]);
  });

  it("stops after five rounds of tools", async () => {
    const loop = { body: { output: [{ type: "function_call", call_id: "c", name: "list_services", arguments: "{}" }] } };
    const { fetch, seen } = api(Array.from({ length: 10 }, () => loop));
    await expect(generate({ ...base, fetch, messages: [], runTool: async () => ({ success: true, message: "" }) })).rejects.toThrow("AI response was empty.");
    expect(seen).toHaveLength(MAX_TOOL_ROUNDS);
  });

  it("says plainly when OpenAI refuses or can't be reached", async () => {
    await expect(generate({ ...base, fetch: api([{ status: 401, body: {} }]).fetch, messages: [], runTool: async () => ({ success: true, message: "" }) })).rejects.toThrow(new AiUnavailableError("AI service credentials are not configured correctly."));
    await expect(generate({ ...base, fetch: api([{ status: 429, body: {} }]).fetch, messages: [], runTool: async () => ({ success: true, message: "" }) })).rejects.toThrow("rate limited");
    const down: AiFetch = async () => Promise.reject(new TypeError("fetch failed"));
    await expect(generate({ ...base, fetch: down, messages: [], runTool: async () => ({ success: true, message: "" }) })).rejects.toThrow("AI service is unreachable.");
  });
});
