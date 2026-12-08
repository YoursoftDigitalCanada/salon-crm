// The call's tools run in the API (calls/remote-tools.ts, PLAN.md review log #75): the model sees the call tools'
// definitions, and each run is one signed POST to the API's internal endpoint; a failure never throws.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { callToolDefinitions, remoteCallTools } from "../src/calls/remote-tools";

const TOKEN = "t".repeat(40);
const TENANT = "11111111-1111-4111-8111-111111111111";
const CALL = "22222222-2222-4222-8222-222222222222";

let server: Server;
let base = "";
let reply: (body: unknown, req: IncomingMessage) => { status: number; body: unknown } = () => ({ status: 200, body: { success: true, message: "ok" } });
const seen: Array<{ url?: string; auth?: string; body: unknown }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += String(c)));
    req.on("end", () => {
      const body: unknown = raw ? JSON.parse(raw) : null;
      seen.push({ url: req.url, auth: req.headers.authorization, body });
      const r = reply(body, req);
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));
beforeEach(() => {
  seen.length = 0;
});

const tools = (o: Partial<Parameters<typeof remoteCallTools>[0]> = {}) => remoteCallTools({ apiUrl: `${base}/`, token: TOKEN, tenantId: TENANT, callId: CALL, ...o });

describe("remote call tools", () => {
  it("shows the model the call tools", () => {
    const names = tools().forModel().map((d) => d.name);
    expect(names).toEqual(callToolDefinitions().map((d) => d.name));
    expect(names).toEqual(expect.arrayContaining(["find_client", "book_appointment", "transfer_call", "end_call"]));
    expect(names).not.toContain("talk_to_human");
  });

  it("runs a tool in the API for this salon and call, with the internal token", async () => {
    reply = () => ({ status: 200, body: { success: true, message: "Known client: Asha", data: { client: { first_name: "Asha" } } } });
    const r = await tools().run("find_client", {}, null);
    expect(r).toEqual({ success: true, message: "Known client: Asha", data: { client: { first_name: "Asha" } } });
    expect(seen).toEqual([{ url: "/api/v1/internal/voice/tools", auth: `Bearer ${TOKEN}`, body: { tenantId: TENANT, callId: CALL, tool: "find_client", args: {} } }]);
  });

  it("passes the model's arguments as they are; the API checks them", async () => {
    reply = () => ({ status: 200, body: { success: false, message: "ref: too short" } });
    const r = await tools().run("confirm_appointment", { ref: "x" }, null);
    expect(r).toEqual({ success: false, message: "ref: too short" });
    expect((seen[0]!.body as { args: unknown }).args).toEqual({ ref: "x" });
  });

  it("never sends a tool the model wasn't shown", async () => {
    const r = await tools().run("delete_everything", {}, null);
    expect(r.success).toBe(false);
    expect(seen).toHaveLength(0);
  });

  it("answers 'unavailable' when the API refuses, errs, answers nonsense or can't be reached", async () => {
    for (const out of [{ status: 401, body: { code: "UNAUTHORIZED" } }, { status: 500, body: {} }, { status: 200, body: "not json" }, { status: 200, body: { ok: 1 } }]) {
      reply = () => out;
      const r = await tools().run("salon_info", {}, null);
      expect(r).toEqual({ success: false, message: "The tool is temporarily unavailable. Continue the conversation." });
    }
    const down = await tools({ apiUrl: "http://127.0.0.1:1" }).run("salon_info", {}, null);
    expect(down.success).toBe(false);
  });

  it("gives up after the time limit", async () => {
    const slow: typeof fetch = (_url, init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const started = Date.now();
    const r = await tools({ fetch: slow, timeoutMs: 50 }).run("salon_info", {}, null);
    expect(r.success).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
