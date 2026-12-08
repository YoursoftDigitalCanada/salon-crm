import { z } from "zod";
import { objectSchema, ToolRegistry, type ToolRun } from "../src";

const echo = {
  name: "echo",
  description: "Says it back.",
  schema: z.object({ text: z.string().min(1) }).strict(),
  jsonSchema: objectSchema({ text: { type: "string" } }, ["text"]),
  execute: async (i: { text: string }, ctx: { who: string }) => ({ success: true, message: `${ctx.who}: ${i.text}` }),
};
const slow = { ...echo, name: "slow", execute: () => new Promise<never>(() => undefined) };
const broken = { ...echo, name: "broken", execute: async () => Promise.reject(new Error("database down")) };

describe("ToolRegistry", () => {
  it("shows the model each tool in the Responses API's function shape", () => {
    const r = new ToolRegistry([echo]);
    expect(r.forModel()).toEqual([{ type: "function", name: "echo", description: "Says it back.", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } }]);
  });

  it("checks the input, runs with the caller's context, and records every run", async () => {
    const runs: ToolRun[] = [];
    const r = new ToolRegistry<{ who: string }>([echo, broken], { onRun: (x) => void runs.push(x) });
    expect(await r.run("echo", { text: "hi" }, { who: "salon A" })).toEqual({ success: true, message: "salon A: hi" });
    expect(await r.run("echo", { text: "" }, { who: "a" })).toMatchObject({ success: false, message: expect.stringMatching(/^Invalid tool input: text:/) });
    expect(await r.run("echo", { text: "x", tenantId: "other" }, { who: "a" })).toMatchObject({ success: false });
    expect(await r.run("nope", {}, { who: "a" })).toEqual({ success: false, message: "Tool is not registered." });
    expect(await r.run("broken", { text: "x" }, { who: "a" })).toEqual({ success: false, message: "database down" });
    expect(runs.map((x) => [x.name, x.status])).toEqual([["echo", "completed"], ["echo", "failed"], ["echo", "failed"], ["nope", "failed"], ["broken", "failed"]]);
  });

  it("gives up on a tool that takes too long", async () => {
    const r = new ToolRegistry([slow], { timeoutMs: 20 });
    expect(await r.run("slow", { text: "x" }, { who: "a" })).toEqual({ success: false, message: "Tool execution timed out after 20ms." });
  });

  it("a failing record keeper doesn't change the answer", async () => {
    const r = new ToolRegistry([echo], { onRun: () => Promise.reject(new Error("no db")) });
    expect((await r.run("echo", { text: "x" }, { who: "a" })).success).toBe(true);
  });
});
