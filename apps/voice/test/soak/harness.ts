// The voice soak harness (PLAN.md Phase 17: "50-call live voice soak + VAD tuning"; review log #27: built and run
// locally against fake telephony, the live run on a real Twilio number is GO_LIVE.md §4 step 6). It drives N calls,
// all at once or one after another, through the voice service's real media-stream path (telephony/media-streams.ts:
// a signed Twilio Media Streams WebSocket on a local HTTP server, `connected`/`start`/`media`/`stop` frames paced at
// 20 ms as Twilio sends them) into the real call engine (realtime/call.ts RealtimeCall with the salon's call tools)
// on the local OpenAI stand-in (realtime/fake-realtime.ts), as test/media-streams.spec.ts does for one call.
// Each call: greeting (held, as if still playing) → the caller talks over it (barge-in: `clear` to the phone,
// response.cancel + conversation.item.truncate to the AI) → the caller says something and stops (turn-taking: the
// AI's answer reaches the phone) → the caller hangs up (`stop`). Measured per call: latency to first audio (stream
// `start` sent → first agent `media` frame received), barge-in (speech_started → `clear` received), turn-taking
// (speech_stopped → the answer's first `media` frame received), and whether it completed (a dropped call is one that
// missed any step, or whose socket closed other than 1000, or that ended other than "caller_hung_up"). Per run: event
// loop delay, heap and active handles before and after (after a forced GC), and calls left open.
// The stand-in answers in-process, so the latencies are this service's own overhead (framing, queueing, the call
// engine), not OpenAI's or the phone network's: those are what the live soak measures. Copied in shape from the agent
// repo's 1/5/20/50-call synthetic stress (docs/realtime-voice-qa-audit-2026-06-18.md, "10. Concurrency").
// Phase 17 review item 9: each call is started by the production starter (calls/receptionist.ts receptionistStarter:
// the salon and caller read, the prompt built, the tools filtered, turn detection from VOICE_VAD_PRESETS), on a stub
// Prisma (the salon per locale, an unknown caller) and a stub call context, so the soak exercises the same objects a
// real call keeps alive; the presets given to the rig reach each call's session.update (CallResult.turnDetection).
import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { callTools, type CallPort, ToolRegistry } from "@salon/ai-tools";
import { twilioSignature } from "@salon/channels";
import { WebSocket } from "ws";
import type { PrismaClient } from "@salon/db";
import type { CallContext } from "../../src/calls/incoming-calls";
import { receptionistStarter } from "../../src/calls/receptionist";
import type { RealtimeConnector } from "../../src/realtime/connector";
import { FAKE_AUDIO_FRAME, FakeRealtime } from "../../src/realtime/fake-realtime";
import type { VadPresets } from "../../src/realtime/vad-presets";
import { attachMediaStreams, type StreamCall, type StreamSession } from "../../src/telephony/media-streams";
import { twilioStreamUrl } from "../../src/telephony/twiml";

const AUTH = "soak-twilio-auth-token";
const PUBLIC = "https://voice.soak.test";
const FRAME_MS = 20;

const nothing = async () => ({ result: "not_found" as const });
/** The salon's side of the tools: answers at once (the tools run in the API; not what this soak measures). */
const port = {
  services: async () => ({ currency: "CAD", allowAnyStaff: true, services: [] }),
  times: async (d: { date: string }) => ({ date: d.date, times: [] }),
  book: async () => ({
    ref: "X",
    status: "confirmed",
    when: "",
    services: "",
    staff: null,
    manageUrl: "",
  }),
  bookings: async () => [],
  cancel: nothing,
  info: async () => ({ name: "Salon" }),
  caller: async () => null,
  reschedule: nothing,
  confirm: nothing,
  waitlist: async () => ({ ref: "W" }),
  feedback: async () => ({ saved: true, followUp: false }),
  sendLink: async () => ({ sent: true, channel: "whatsapp" }),
  takeMessage: async () => ({ taskId: "t" }),
  transfer: async () => ({ result: "no_number" }),
  end: async () => undefined,
} as unknown as CallPort;

export interface CallResult {
  callSid: string;
  language: string;
  firstAudioMs?: number;
  bargeInMs?: number;
  turnMs?: number;
  cancelSent: boolean;
  truncateSent: boolean;
  closeCode?: number;
  endReason?: string;
  /** The turn_detection the call's realtime session was given (the locale's preset). */
  turnDetection?: Record<string, unknown>;
  dropped: boolean;
  error?: string;
}

export interface Stats {
  n: number;
  p50: number;
  p95: number;
  max: number;
}

export interface SoakReport {
  mode: "concurrent" | "sequential";
  calls: number;
  completed: number;
  dropped: number;
  firstAudioMs: Stats;
  bargeInMs: Stats;
  turnMs: Stats;
  bargeInCancelled: number;
  eventLoopDelayP99Ms: number;
  wallMs: number;
  results: CallResult[];
}

export interface MemoryReport {
  heapBeforeMb: number;
  heapAfterMb: number;
  heapGrowthMb: number;
  handlesBefore: number;
  handlesAfter: number;
  handleKindsAfter: Record<string, number>;
  openCalls: number;
}

/** Locales the soak rotates through (the launch's; realtime/vad-presets.ts). */
const LOCALES: Array<[string, string]> = [
  ["en", "CA"],
  ["fr", "CA"],
  ["en", "IN"],
  ["hi", "IN"],
];

export function stats(values: number[]): Stats {
  const v = [...values].sort((a, b) => a - b);
  const at = (q: number) =>
    v.length ? v[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)]! : 0;
  const round = (x: number) => Math.round(x * 100) / 100;
  return {
    n: v.length,
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(v[v.length - 1] ?? 0),
  };
}

/** A GC we can call without `node --expose-gc` (for the heap numbers). */
export function gcFunction(): () => void {
  const g = (globalThis as { gc?: () => void }).gc;
  if (g) return g;
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
}

const handleCount = () => process.getActiveResourcesInfo().filter((r) => r !== "TTYWrap").length;
/** Active resources by kind (for a leak's report). */
export const handleKinds = () =>
  process
    .getActiveResourcesInfo()
    .reduce<Record<string, number>>((a, k) => ((a[k] = (a[k] ?? 0) + 1), a), {});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Tenants of the stub salon, one per country (withTenant takes only UUIDs). */
const TENANTS: Record<string, string> = {
  CA: "5a0a0000-0000-4000-8000-0000000000ca",
  IN: "5a0a0000-0000-4000-8000-0000000000a1",
};

/**
 * A Prisma stand-in with just what receptionistStarter reads for an inbound call (callFacts): the salon by tenant, and
 * no client for the caller's number. withTenant runs `$transaction(fn)` and one `$queryRaw` (set_config).
 */
function stubPrisma(): PrismaClient {
  const country = (id: string) => Object.entries(TENANTS).find(([, t]) => t === id)?.[0] ?? "CA";
  const tx = {
    $queryRaw: async () => [],
    tenant: {
      findUniqueOrThrow: async (q: { where: { id: string } }) => {
        const c = country(q.where.id);
        return { name: "Soak Salon", businessType: "salon", country: c, timezone: c === "IN" ? "Asia/Kolkata" : "America/Toronto" };
      },
    },
    client: { findFirst: async () => null, findMany: async () => [] },
    appointment: { findFirst: async () => null },
  };
  return { $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as PrismaClient;
}

/** The voice service's media-stream path on a local port, each call started by receptionistStarter on a stand-in AI. */
export class SoakRig {
  /**
   * aiLatencyMs: a simulated provider delay before each AI response and before the session opens (default 0).
   * vadPresets: VOICE_VAD_PRESETS as parsed at start, passed to the starter.
   */
  constructor(
    private readonly aiLatencyMs = 0,
    private readonly vadPresets: VadPresets = {},
  ) {}
  private server!: Server;
  private detach!: () => void;
  private base = "";
  private n = 0;
  /** The call whose tools were just asked for: the starter asks for the connector in the same synchronous step. */
  private starting: string | null = null;
  readonly ais = new Map<string, FakeRealtime>();
  readonly live = new Map<string, StreamCall>();
  readonly ends = new Map<string, string>();

  /** One stand-in AI per call, keyed by the call (see `starting`). */
  private connector(): RealtimeConnector {
    const callSid = this.starting;
    this.starting = null;
    if (!callSid) throw new Error("connector asked for outside a call's start");
    const ai = new FakeRealtime([
      { say: "Hello, thanks for calling.", hold: true },
      { say: "Sure, I can book that for you." },
    ]);
    this.ais.set(callSid, ai);
    if (this.aiLatencyMs <= 0) return ai.connector;
    return async (handlers, id) => {
      await sleep(this.aiLatencyMs);
      return ai.connector(
        {
          onClose: handlers.onClose,
          onEvent: async (e) => {
            if (e.type === "response.created") await sleep(this.aiLatencyMs);
            return handlers.onEvent(e);
          },
        },
        id,
      );
    };
  }

  async start() {
    const starter = receptionistStarter({
      prisma: stubPrisma(),
      connector: () => this.connector(),
      tools: (ctx) => {
        this.starting = ctx.providerCallSid;
        return new ToolRegistry<unknown>(callTools(port));
      },
      vadPresets: this.vadPresets,
    });
    const session: StreamSession = {
      secret: AUTH,
      begin: async (info, leg) => {
        const i = Number(info.callSid.split("_")[1] ?? 0);
        const [language, country] = LOCALES[i % LOCALES.length]!;
        const ctx: CallContext = {
          tenantId: TENANTS[country]!,
          callId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
          provider: "twilio",
          callerE164: "+15550100000",
          calledE164: "+15550100001",
          providerCallSid: info.callSid,
          agent: { id: "soak-agent", name: "Maya", voice: "coral", language, persona: null, greeting: null, enabledTools: [], transferNumber: null, vadConfig: null },
          finish: async (reason) => {
            if (this.ends.has(info.callSid)) return;
            this.ends.set(info.callSid, reason);
            this.live.delete(info.callSid);
            this.ais.delete(info.callSid);
          },
          transcript: () => undefined,
        };
        const call = await starter(ctx, leg);
        this.live.set(info.callSid, call);
        return call;
      },
    };
    this.server = createServer((_req, res) => res.end());
    this.detach = attachMediaStreams(this.server, {
      publicBaseUrl: PUBLIC,
      session: async (provider, t) =>
        provider === "twilio" && t.startsWith("soak_") ? session : null,
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.base = `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop() {
    this.detach();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** One call, end to end, as Twilio would carry it. */
  async call(): Promise<CallResult> {
    const i = ++this.n;
    const callSid = `CA_${i}`;
    const token = `soak_${i}`;
    const [language, country] = LOCALES[i % LOCALES.length]!;
    const r: CallResult = {
      callSid,
      language: `${language}-${country}`,
      cancelSent: false,
      truncateSent: false,
      dropped: true,
    };
    const ws = new WebSocket(`${this.base}/ws/twilio-media/${token}`, {
      headers: { "x-twilio-signature": twilioSignature(AUTH, twilioStreamUrl(PUBLIC, token), {}) },
    });
    const waiters: Array<{
      ok: (e: Record<string, unknown>) => boolean;
      resolve: (t: number) => void;
    }> = [];
    ws.on("message", (d) => {
      const at = performance.now();
      const e = JSON.parse(d.toString()) as Record<string, unknown>;
      for (const w of waiters.splice(0)) {
        if (w.ok(e)) w.resolve(at);
        else waiters.push(w);
      }
    });
    const next = (event: string, timeoutMs = 5_000) =>
      new Promise<number>((resolve, reject) => {
        const t = setTimeout(
          () => reject(new Error(`no ${event} within ${timeoutMs} ms`)),
          timeoutMs,
        );
        waiters.push({
          ok: (e) => e.event === event,
          resolve: (at) => (clearTimeout(t), resolve(at)),
        });
      });
    const closed = new Promise<number>((res) => ws.on("close", (code) => res(code)));
    ws.on("error", () => undefined);
    let pacer: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((res, rej) => {
        ws.once("open", () => res());
        ws.once("unexpected-response", (_q, s) => rej(new Error(`handshake ${s.statusCode}`)));
      });
      const send = (e: unknown) => ws.send(JSON.stringify(e));
      send({ event: "connected", protocol: "Call", version: "1.0.0" });
      const firstAudio = next("media");
      const t0 = performance.now();
      send({
        event: "start",
        streamSid: `MZ_${i}`,
        start: {
          streamSid: `MZ_${i}`,
          callSid,
          accountSid: "AC_soak",
          tracks: ["inbound"],
          mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
        },
      });
      // The caller's line: a frame every 20 ms, silence included, for the whole call (as Twilio sends).
      let chunk = 0;
      pacer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN)
          send({
            event: "media",
            streamSid: `MZ_${i}`,
            media: {
              track: "inbound",
              chunk: String(++chunk),
              timestamp: String(chunk * FRAME_MS),
              payload: FAKE_AUDIO_FRAME,
            },
          });
      }, FRAME_MS);
      r.firstAudioMs = (await firstAudio) - t0;
      await sleep(5 * FRAME_MS);
      const ai = this.ais.get(callSid);
      if (!ai) throw new Error("the call has no AI session");
      r.turnDetection = (
        ai.of("session.update")[0] as { session?: { audio?: { input?: { turn_detection?: Record<string, unknown> } } } } | undefined
      )?.session?.audio?.input?.turn_detection;

      // Barge-in: the caller talks over the greeting.
      const cleared = next("clear");
      const t1 = performance.now();
      await ai.interrupt();
      r.bargeInMs = (await cleared) - t1;
      r.cancelSent = ai.of("response.cancel").length > 0;
      r.truncateSent = ai.of("conversation.item.truncate").length > 0;
      await ai.idle();

      // Turn-taking: the caller says something and stops; the answer reaches the phone.
      const answer = next("media");
      const t2 = performance.now();
      await ai.caller("I'd like a haircut tomorrow at five.");
      r.turnMs = (await answer) - t2;
      await sleep(5 * FRAME_MS);

      send({ event: "stop", streamSid: `MZ_${i}`, stop: { accountSid: "AC_soak", callSid } });
      let guard: NodeJS.Timeout | undefined;
      r.closeCode = await Promise.race([
        closed,
        new Promise<number>((res) => (guard = setTimeout(() => res(-1), 5_000))),
      ]);
      clearTimeout(guard);
      for (let k = 0; k < 100 && !this.ends.has(callSid); k++) await sleep(5);
      r.endReason = this.ends.get(callSid);
      r.dropped = !(
        r.closeCode === 1000 &&
        r.endReason === "caller_hung_up" &&
        r.cancelSent &&
        r.truncateSent
      );
    } catch (e) {
      r.error = e instanceof Error ? e.message : String(e);
      ws.terminate();
    } finally {
      if (pacer) clearInterval(pacer);
    }
    return r;
  }
}

function report(
  mode: SoakReport["mode"],
  results: CallResult[],
  wallMs: number,
  loopP99: number,
): SoakReport {
  const num = (k: "firstAudioMs" | "bargeInMs" | "turnMs") =>
    results.map((r) => r[k]).filter((v): v is number => typeof v === "number");
  const dropped = results.filter((r) => r.dropped).length;
  return {
    mode,
    calls: results.length,
    completed: results.length - dropped,
    dropped,
    firstAudioMs: stats(num("firstAudioMs")),
    bargeInMs: stats(num("bargeInMs")),
    turnMs: stats(num("turnMs")),
    bargeInCancelled: results.filter((r) => r.cancelSent && r.truncateSent).length,
    eventLoopDelayP99Ms: loopP99,
    wallMs: Math.round(wallMs),
    results,
  };
}

/** Runs `calls` calls, all at once or one after another, on the rig. */
export async function soak(
  rig: SoakRig,
  mode: SoakReport["mode"],
  calls: number,
): Promise<SoakReport> {
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const t = performance.now();
  let results: CallResult[];
  if (mode === "concurrent") {
    results = await Promise.all(Array.from({ length: calls }, () => rig.call()));
  } else {
    results = [];
    for (let i = 0; i < calls; i++) results.push(await rig.call());
  }
  const wall = performance.now() - t;
  loop.disable();
  return report(mode, results, wall, Math.round((loop.percentile(99) / 1e6) * 100) / 100);
}

/** The heap after a forced GC (twice, with a pause), in MB: the soak's baseline before round 1 and its total after. */
export async function settledHeapMb(): Promise<number> {
  const gc = gcFunction();
  await sleep(50);
  gc();
  await sleep(10);
  gc();
  return Math.round((process.memoryUsage().heapUsed / 1024 / 1024) * 100) / 100;
}

/** Heap and handles around a run, after a forced GC each side (a warm-up run first, so lazy loading isn't counted). */
export async function withMemory<T>(
  rig: SoakRig,
  run: () => Promise<T>,
): Promise<{ result: T; memory: MemoryReport }> {
  const gc = gcFunction();
  const settle = async () => {
    await sleep(50);
    gc();
    await sleep(10);
    gc();
  };
  await settle();
  const heapBefore = process.memoryUsage().heapUsed;
  const handlesBefore = handleCount();
  const result = await run();
  await settle();
  const heapAfter = process.memoryUsage().heapUsed;
  const mb = (b: number) => Math.round((b / 1024 / 1024) * 100) / 100;
  return {
    result,
    memory: {
      heapBeforeMb: mb(heapBefore),
      heapAfterMb: mb(heapAfter),
      heapGrowthMb: mb(heapAfter - heapBefore),
      handlesBefore,
      handlesAfter: handleCount(),
      handleKindsAfter: handleKinds(),
      openCalls: rig.live.size + rig.ais.size,
    },
  };
}

/** A short table of a run, for the log and the decisions file. */
export function summary(r: SoakReport, m?: MemoryReport): string {
  const s = (x: Stats) => `p50 ${x.p50} / p95 ${x.p95} / max ${x.max} ms`;
  return [
    `${r.mode} ${r.calls} calls in ${r.wallMs} ms: completed ${r.completed}, dropped ${r.dropped}`,
    `  first audio: ${s(r.firstAudioMs)}`,
    `  barge-in (speech_started → clear): ${s(r.bargeInMs)}; cancel+truncate sent on ${r.bargeInCancelled}/${r.calls}`,
    `  turn-taking (speech_stopped → answer audio): ${s(r.turnMs)}`,
    `  event loop delay p99: ${r.eventLoopDelayP99Ms} ms`,
    ...(m
      ? [
          `  heap ${m.heapBeforeMb} → ${m.heapAfterMb} MB (${m.heapGrowthMb >= 0 ? "+" : ""}${m.heapGrowthMb}), handles ${m.handlesBefore} → ${m.handlesAfter}, calls left open ${m.openCalls}`,
        ]
      : []),
  ].join("\n");
}
