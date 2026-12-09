// The salon's AI receptionist starting on a call (calls/receptionist.ts), on a real Postgres (RLS): it reads the
// salon and the caller inside that salon only, builds the prompt, gives the model the call's tools, greets, runs a
// tool the model calls through the call's tool set, and saves how the call ended. Also which settings turn it on.
import { callToolDefinitions } from "../src/calls/remote-tools";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import type { ToolResult } from "@salon/ai-tools";
import { defaultStarter } from "../src/app.module";
import type { CallContext } from "../src/calls/incoming-calls";
import { callFacts, mapRealtimeVoice, receptionistStarter, vadFrom } from "../src/calls/receptionist";
import { readEnv } from "../src/env";
import { FakeRealtime } from "../src/realtime/fake-realtime";
import { dialTwiml } from "../src/telephony/twiml";

const CALLER = "+15145550177";
const NOW = new Date("2026-12-08T15:00:00Z");

let admin: PrismaClient;
let prisma: PrismaClient;
let clientId: string;
let zone: string;

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 2 });
  prisma = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 2 });
  const branch = await admin.branch.findFirstOrThrow({ where: { tenantId: DEMO.glow.id }, select: { id: true, timezone: true } });
  zone = branch.timezone;
  const client = await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "Asha", lastName: "Rao", phoneE164: CALLER } });
  clientId = client.id;
  await admin.appointment.createMany({
    data: [
      // Past and cancelled visits don't count; the next one does.
      { tenantId: DEMO.glow.id, branchId: branch.id, clientId, refCode: "RCPAST1", startsAt: new Date("2026-12-01T15:00:00Z"), endsAt: new Date("2026-12-01T16:00:00Z") },
      { tenantId: DEMO.glow.id, branchId: branch.id, clientId, refCode: "RCCANC1", status: "cancelled", startsAt: new Date("2026-12-09T14:00:00Z"), endsAt: new Date("2026-12-09T15:00:00Z") },
      { tenantId: DEMO.glow.id, branchId: branch.id, clientId, refCode: "RCNEXT1", startsAt: new Date("2026-12-10T15:30:00Z"), endsAt: new Date("2026-12-10T16:30:00Z") },
    ],
  });
});
afterAll(async () => {
  await admin.appointment.deleteMany({ where: { clientId } });
  await admin.client.delete({ where: { id: clientId } });
  await admin.$disconnect();
  await prisma.$disconnect();
});

const ctx = (o: Partial<CallContext> = {}): CallContext & { ended: string[] } => {
  const ended: string[] = [];
  return {
    tenantId: DEMO.glow.id,
    callId: "33333333-3333-4333-8333-333333333333",
    provider: "twilio",
    callerE164: CALLER,
    calledE164: "+15145550190",
    providerCallSid: "CA123",
    agent: { id: "a", name: "Maya", voice: "nova", language: "en", persona: "Hair and nails in Montreal.", greeting: "Thanks for calling Glow Studio!", enabledTools: [], transferNumber: "+15145550000", vadConfig: { mode: "server_vad", silenceDurationMs: 600 } },
    finish: async (r) => {
      ended.push(r);
    },
    ended,
    ...o,
  };
};

const leg = () => {
  const played: string[] = [];
  const hung: string[] = [];
  return { played, hung, play: (p: string) => (played.push(p), true), clear: () => undefined, hangUp: (r: string) => void hung.push(r) };
};

describe("receptionist", () => {
  it("knows a returning caller and their next visit, in the branch's time", async () => {
    const f = await callFacts(prisma, ctx(), NOW);
    expect(f.salon.name).toBeTruthy();
    const local = new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date("2026-12-10T15:30:00Z"));
    expect(f.caller).toEqual({ name: "Asha Rao", upcomingAppointment: `${local} (${zone})` });
    expect(local).toMatch(/December 2026/);
  });

  it("treats a new or hidden number, and another salon's client, as a new caller", async () => {
    expect((await callFacts(prisma, ctx({ callerE164: "+15145550000" }), NOW)).caller).toBeNull();
    expect((await callFacts(prisma, ctx({ callerE164: "anonymous" }), NOW)).caller).toBeNull();
    expect((await callFacts(prisma, ctx({ tenantId: DEMO.urban.id }), NOW)).caller).toBeNull();
  });

  it("starts the AI with the salon's prompt and tools, runs a tool, and saves the end", async () => {
    const ai = new FakeRealtime([{ say: "Hi Asha!" }, { tool: "find_client", args: {} }, { say: "See you Thursday." }]);
    const runs: Array<{ name: string; args: unknown }> = [];
    const defs = callToolDefinitions();
    const tools = { forModel: () => defs, run: async (name: string, args: unknown): Promise<ToolResult> => (runs.push({ name, args }), { success: true, message: "Known client: Asha" }) };
    const c = ctx();
    const l = leg();
    const call = await receptionistStarter({ prisma, connector: () => ai.connector, tools: () => tools, transcriptionModel: "gpt-4o-mini-transcribe", now: () => NOW })(c, l);
    await ai.idle();
    const update = ai.of("session.update")[0] as { session: { instructions: string; tools: Array<{ name: string }>; audio: { input: { turn_detection: Record<string, unknown> }; output: { voice: string } } } };
    expect(update.session.instructions).toContain("You are Maya, the appointment booking AI employee for");
    expect(update.session.instructions).toContain("Customer name: Asha Rao");
    expect(update.session.instructions).toContain("Call transfer:");
    expect(update.session.tools.map((t) => t.name)).toEqual(defs.map((t) => t.name));
    expect(update.session.audio.output.voice).toBe("coral");
    expect(update.session.audio.input.turn_detection).toMatchObject({ type: "server_vad", silence_duration_ms: 600 });
    expect((ai.of("response.create")[0] as { response: { instructions: string } }).response.instructions).toContain("Thanks for calling Glow Studio!");
    expect(l.played.length).toBeGreaterThan(0);

    await ai.caller("Is my booking still on?");
    expect(runs).toEqual([{ name: "find_client", args: {} }]);
    await call.stop("caller_hung_up");
    await new Promise((r) => setImmediate(r));
    expect(c.ended).toEqual(["caller_hung_up"]);
    expect(ai.closed).toBe(true);
  });

  describe("putting the caller through", () => {
    const transferring = async (dial?: (sid: string, to: string, ctx: CallContext) => Promise<void>, o: Partial<CallContext> = {}) => {
      const ai = new FakeRealtime([{ say: "Hello!" }, { tool: "transfer_call", args: { reason: "wants a stylist" } }, { say: "I'm putting you through now." }]);
      const runs: string[] = [];
      const defs = callToolDefinitions();
      const tools = { forModel: () => defs, run: async (name: string): Promise<ToolResult> => (runs.push(name), { success: true, message: "Transferring now.", data: { result: "transferring" } }) };
      const c = ctx(o);
      const l = leg();
      await receptionistStarter({ prisma, connector: () => ai.connector, tools: () => tools, now: () => NOW, transfer: dial ? { twilio: dial } : {} })(c, l);
      await ai.idle();
      await ai.caller("Can I talk to someone?");
      // The AI's last sentence plays, then (1.2 s at least, as the agent waits for end_call) the call is handed over.
      await new Promise((r) => setTimeout(r, 1_500));
      const output = ai.of("conversation.item.create").map((e) => JSON.parse((e as { item: { output: string } }).item.output) as ToolResult);
      return { c, l, runs, output };
    };

    it("dials the salon's transfer number after the AI says so", async () => {
      const dialled: Array<[string, string]> = [];
      const { c, l, runs } = await transferring(async (sid, to) => void dialled.push([sid, to]));
      expect(runs).toEqual(["transfer_call"]);
      expect(dialled).toEqual([["CA123", "+15145550000"]]);
      // Saved by the hand-over once the dial went through (the call's own "transferred" after it changes nothing).
      expect(c.ended[0]).toBe("transferred");
      expect(l.hung).toEqual(["transferred"]);
    });

    it("is saved as transferred even when Twilio stops the stream while the dial request is still going", async () => {
      const ai = new FakeRealtime([{ say: "Hello!" }, { tool: "transfer_call", args: { reason: "wants a stylist" } }, { say: "I'm putting you through now." }]);
      const defs = callToolDefinitions();
      const tools = { forModel: () => defs, run: async (): Promise<ToolResult> => ({ success: true, message: "Transferring now.", data: { result: "transferring" } }) };
      // The call's end is saved once, first reason wins (as IncomingCalls' finish).
      const c = ctx();
      const saved: string[] = [];
      let first: Promise<void> | undefined;
      c.finish = (r) => (saved.push(r), (first ??= Promise.resolve(void c.ended.push(r))));
      let dialled!: () => void;
      const dial = () => new Promise<void>((r) => (dialled = r));
      const stream = await receptionistStarter({ prisma, connector: () => ai.connector, tools: () => tools, now: () => NOW, transfer: { twilio: dial } })(c, leg());
      await ai.idle();
      await ai.caller("Can I talk to someone?");
      await new Promise((r) => setTimeout(r, 1_500));
      expect(dialled).toEqual(expect.any(Function));
      // Twilio runs the <Dial> and stops our stream before our dial request has returned: IncomingCalls stops the call,
      // then saves the stop's reason.
      const stopped = Promise.resolve(stream.stop("caller_hung_up")).then(() => c.finish("caller_hung_up"));
      await new Promise((r) => setTimeout(r, 20));
      expect(c.ended).toEqual([]);
      dialled();
      await stopped;
      expect(c.ended).toEqual(["transferred"]);
      expect(saved[0]).toBe("transferred");
    });

    it("ends the call as failed, with why, when the dial request fails", async () => {
      const { c, l } = await transferring(async () => {
        throw new Error("Call is not in-progress (Twilio 21220)");
      });
      expect(c.ended[0]).toBe("failed: transfer: Call is not in-progress (Twilio 21220)");
      expect(l.hung).toEqual(["transferred"]);
    });

    it("refuses on a line that can't transfer (Exotel, or no account), so the AI offers a message", async () => {
      for (const o of [{ provider: "exotel" as const }, { providerCallSid: null }]) {
        const { c, runs, output } = await transferring(async () => undefined, o);
        expect(runs).toEqual([]);
        expect(output[0]).toMatchObject({ success: false, message: expect.stringContaining("offer to take a message") });
        expect(c.ended).toEqual([]);
      }
      const { runs } = await transferring(undefined);
      expect(runs).toEqual([]);
    });

    it("Phase 18A: dials with the call's own Twilio account (the salon's, or the platform's), and not without one", async () => {
      const salon = { accountSid: `AC${"a".repeat(32)}`, authToken: "b".repeat(32) };
      const used: Array<CallContext["twilioAccount"]> = [];
      const { c } = await transferring(async (_sid, _to, call) => void used.push(call.twilioAccount), { twilioAccount: salon });
      expect(used).toEqual([salon]);
      expect(c.ended[0]).toBe("transferred");
      // The call's account isn't there (the salon's own account was disconnected, or no platform account): no transfer.
      const none = await transferring(async () => void used.push(null), { twilioAccount: null });
      expect(none.runs).toEqual([]);
      expect(none.output[0]).toMatchObject({ success: false, message: expect.stringContaining("offer to take a message") });
      expect(used).toHaveLength(1);
    });

    it("dials with Twilio's <Dial>", () => {
      expect(dialTwiml("+15145550000")).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Dial>+15145550000</Dial></Response>');
    });
  });

  it("maps voices and turn detection as the agent does", () => {
    expect([mapRealtimeVoice("cedar"), mapRealtimeVoice("onyx"), mapRealtimeVoice(null), mapRealtimeVoice("robot")]).toEqual(["cedar", "cedar", "alloy", "alloy"]);
    expect(vadFrom({})).toBeUndefined();
    expect(vadFrom({ mode: "semantic_vad", eagerness: "low" })).toEqual({ mode: "semantic_vad", eagerness: "low" });
    expect(vadFrom({ mode: "server_vad", threshold: 7 })).toBeUndefined();
  });

  it("is on only with the API token and an AI voice", () => {
    const base = { DATABASE_URL: process.env.TEST_DATABASE_URL!, REDIS_URL: process.env.TEST_REDIS_URL!, CORS_ORIGINS: "http://localhost:5173" };
    const token = "v".repeat(40);
    expect(defaultStarter(readEnv(base), prisma)).toBeUndefined();
    expect(defaultStarter(readEnv({ ...base, VOICE_INTERNAL_TOKEN: "" }), prisma)).toBeUndefined();
    expect(defaultStarter(readEnv({ ...base, VOICE_INTERNAL_TOKEN: token }), prisma)).toEqual(expect.any(Function));
    expect(defaultStarter(readEnv({ ...base, VOICE_INTERNAL_TOKEN: token, AI_MODE: "live" }), prisma)).toBeUndefined();
    expect(defaultStarter(readEnv({ ...base, VOICE_INTERNAL_TOKEN: token, AI_MODE: "live", OPENAI_API_KEY: "test-key-not-real-000000" }), prisma)).toEqual(expect.any(Function));
    expect(() => defaultStarter(readEnv({ ...base, NODE_ENV: "production", VOICE_PUBLIC_URL: "https://voice.salon.test", VOICE_INTERNAL_TOKEN: token, AI_MODE: "fake" }), prisma)).toThrow("AI_MODE=fake");
  });
});
