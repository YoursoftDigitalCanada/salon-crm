// AI_MODE=fake (PLAN.md review log #62): a local stand-in for OpenAI's Responses API, so the WhatsApp bot can be built
// and tested without the network or a key. It answers what a test scripted for the salon (POST /dev/ai/script), in
// order, and keeps every request it got (GET /dev/ai/calls), so a test can see the instructions, the tools offered and
// what each tool answered. Nothing scripted: a polite fixed answer. Kept per salon, so parallel tests don't mix.
import type { AiFetch } from "@salon/ai-tools";
import type { Redis } from "ioredis";

export const FAKE_AI_SCRIPT = "dev:ai:script:";
export const FAKE_AI_CALLS = "dev:ai:calls:";
export const FAKE_AI_DEFAULT = "Thanks for your message! (AI stand-in)";

/** One scripted answer: words, one or more tool calls, or a raw Responses body; `status` plays an OpenAI error. */
export type FakeAiAnswer =
  | { text: string; usage?: { input: number; output: number } }
  | { calls: Array<{ name: string; arguments: Record<string, unknown> }> }
  | { status: number }
  | { raw: Record<string, unknown> };

let seq = 0;

export function fakeOpenAi(redis: Redis, tenantId: string): AiFetch {
  return async (_url, init) => {
    const request = JSON.parse(init.body) as Record<string, unknown>;
    await redis.multi().lpush(FAKE_AI_CALLS + tenantId, JSON.stringify(request)).ltrim(FAKE_AI_CALLS + tenantId, 0, 99).expire(FAKE_AI_CALLS + tenantId, 3600).exec();
    const next = await redis.lpop(FAKE_AI_SCRIPT + tenantId);
    const a = (next ? JSON.parse(next) : { text: FAKE_AI_DEFAULT }) as FakeAiAnswer;
    if ("status" in a) return { ok: false, status: a.status, json: async () => ({ error: { message: "stand-in error" } }) };
    const body =
      "raw" in a
        ? a.raw
        : "calls" in a
          ? { id: `resp_fake_${++seq}`, model: "fake-model", output: a.calls.map((c) => ({ type: "function_call", id: `fc_fake_${++seq}`, call_id: `call_fake_${++seq}`, name: c.name, arguments: JSON.stringify(c.arguments) })), usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } }
          : { id: `resp_fake_${++seq}`, model: "fake-model", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: a.text }] }], usage: { input_tokens: a.usage?.input ?? 100, output_tokens: a.usage?.output ?? 20, total_tokens: (a.usage?.input ?? 100) + (a.usage?.output ?? 20) } };
    return { ok: true, status: 200, json: async () => body };
  };
}

export const liveAiFetch: AiFetch = async (url, init) => {
  const r = await fetch(url, init);
  return { ok: r.ok, status: r.status, json: () => r.json() };
};
