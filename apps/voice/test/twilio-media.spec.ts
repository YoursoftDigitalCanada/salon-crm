// Twilio Media Streams (review log #74, step 3), against a local HTTP server and a ws client playing Twilio: only a
// stream signed with the call's account auth token over its own URL is let in, `start` starts the call (the AI
// receptionist on the local OpenAI stand-in), the caller's audio reaches OpenAI, the agent's audio goes back as
// `media` frames, a barge-in sends `clear`, and `stop` ends the call. Plus the TwiML that points Twilio at it.
import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { twilioSignature } from "@salon/channels";
import { callTools, type CallPort, ToolRegistry } from "@salon/ai-tools";
import { WebSocket } from "ws";
import { RealtimeCall } from "../src/realtime/call";
import { FAKE_AUDIO_FRAME, FakeRealtime } from "../src/realtime/fake-realtime";
import { allowedOrigin, attachTwilioMedia, type StreamSession } from "../src/telephony/twilio-media";
import { connectStreamTwiml, escapeXml, twilioStreamUrl, unavailableTwiml } from "../src/telephony/twiml";

const AUTH = "twilio-auth-token-test";
const PUBLIC = "https://voice.salon.test";
const TOKEN = "tok_abc123";

const nothing = async () => ({ result: "not_found" as const });
const port = {
  services: async () => ({ currency: "CAD", allowAnyStaff: true, services: [] }),
  times: async (d: { date: string }) => ({ date: d.date, times: [] }),
  book: async () => ({ ref: "X", status: "confirmed", when: "", services: "", staff: null, manageUrl: "" }),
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

let server: Server;
let base: string;
let detach: () => void;
let ai: FakeRealtime;
let calls: Array<{ callSid: string; streamSid: string; ends: string[]; call: RealtimeCall }>;

const session: StreamSession = {
  authToken: AUTH,
  async begin(info, leg) {
    const ends: string[] = [];
    const call = new RealtimeCall(
      { tenantId: "t-1", callId: info.callSid, instructions: "You are the receptionist.", greeting: "Greet.", language: "en-IN", voice: "coral", tools: new ToolRegistry<unknown>(callTools(port)) },
      leg,
      ai.connector,
      { onTranscript: () => undefined, onEnd: (r) => ends.push(r) },
    );
    calls.push({ ...info, ends, call });
    await call.start();
    return call;
  },
};

beforeEach(async () => {
  ai = new FakeRealtime([{ say: "Hello, Salon here.", hold: true }]);
  calls = [];
  server = createServer((_req, res) => res.end());
  detach = attachTwilioMedia(server, { publicBaseUrl: PUBLIC, session: async (t) => (t === TOKEN ? session : null) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  detach();
  await new Promise<void>((r) => server.close(() => r()));
});

const signed = (token: string, authToken = AUTH) => ({ "x-twilio-signature": twilioSignature(authToken, twilioStreamUrl(PUBLIC, token), {}) });

function open(token: string, headers: Record<string, string>) {
  const ws = new WebSocket(`${base}/ws/twilio-media/${token}`, { headers });
  const got: Array<Record<string, any>> = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  ws.on("message", (d) => got.push(JSON.parse(d.toString())));
  const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
  const opened = new Promise<"open" | number>((r) => {
    ws.on("open", () => r("open"));
    ws.on("unexpected-response", (_req, res) => r(res.statusCode ?? 0));
    ws.on("error", () => undefined);
  });
  return { ws, got, closed, opened, send: (e: unknown) => ws.send(JSON.stringify(e)) };
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
};

describe("Twilio media streams", () => {
  it("lets in only a stream signed with the call's account auth token over its own URL", async () => {
    expect(await open(TOKEN, {}).opened).toBe(403);
    expect(await open(TOKEN, signed(TOKEN, "someone-elses-token")).opened).toBe(403);
    // Signed right, but for another call's URL.
    expect(await open(TOKEN, signed("tok_other")).opened).toBe(403);
    // Unknown or used token.
    expect(await open("tok_other", signed("tok_other")).opened).toBe(403);
    // Twilio's origin (or none, as Twilio sends) is fine; a web page's isn't.
    expect(await open(TOKEN, { ...signed(TOKEN), origin: "https://evil.example" }).opened).toBe(403);
    const ok = open(TOKEN, { ...signed(TOKEN), origin: "https://media.twilio.com" });
    expect(await ok.opened).toBe("open");
    ok.ws.close();
  });

  it("runs the call: start → greeting as media frames, caller audio to OpenAI, barge-in clears, stop ends it", async () => {
    const t = open(TOKEN, signed(TOKEN));
    expect(await t.opened).toBe("open");
    t.send({ event: "connected", protocol: "Call", version: "1.0.0" });
    t.send({ event: "start", sequenceNumber: "1", start: { streamSid: "MZ1", callSid: "CA1", accountSid: "AC1", tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } }, streamSid: "MZ1" });
    await until(() => t.got.some((e) => e.event === "media"));
    expect(calls.map((c) => [c.callSid, c.streamSid])).toEqual([["CA1", "MZ1"]]);
    expect(t.got[0]).toEqual({ event: "media", streamSid: "MZ1", media: { payload: FAKE_AUDIO_FRAME } });

    t.send({ event: "media", streamSid: "MZ1", media: { track: "inbound", chunk: "1", timestamp: "20", payload: "AAAA" } });
    t.send({ event: "dtmf", streamSid: "MZ1", dtmf: { track: "inbound_track", digit: "1" } });
    t.send({ event: "mark", streamSid: "MZ1", mark: { name: "m1" } });
    await until(() => ai.audioIn.length === 1);
    expect(ai.audioIn).toEqual(["AAAA"]);

    await ai.interrupt();
    await until(() => t.got.some((e) => e.event === "clear"));
    expect(t.got.find((e) => e.event === "clear")).toEqual({ event: "clear", streamSid: "MZ1" });

    t.send({ event: "stop", streamSid: "MZ1", stop: { accountSid: "AC1", callSid: "CA1" } });
    expect(await t.closed).toBe(1000);
    await until(() => calls[0]!.call.isEnded);
    expect(ai.closed).toBe(true);
  });

  it("ends the call when Twilio's socket just goes away, and closes on a frame that isn't JSON", async () => {
    const a = open(TOKEN, signed(TOKEN));
    await a.opened;
    a.send({ event: "start", start: { streamSid: "MZ2", callSid: "CA2" } });
    await until(() => calls.length === 1);
    a.ws.terminate();
    await until(() => calls[0]!.call.isEnded);

    const b = open(TOKEN, signed(TOKEN));
    await b.opened;
    b.ws.send("not json");
    expect(await b.closed).toBe(1003);
  });

  it("drops the agent's audio rather than queueing it when the socket is backed up", async () => {
    detach();
    detach = attachTwilioMedia(server, { publicBaseUrl: PUBLIC, session: async () => session, maxBufferedAudioPackets: 0 });
    const t = open(TOKEN, signed(TOKEN));
    await t.opened;
    t.send({ event: "start", start: { streamSid: "MZ3", callSid: "CA3" } });
    await until(() => calls.length === 1);
    await ai.idle();
    await new Promise((r) => setTimeout(r, 20));
    expect(t.got.filter((e) => e.event === "media")).toEqual([]);
    t.ws.close();
  });

  it("allows Twilio's and local origins only", () => {
    expect(allowedOrigin(undefined)).toBe(true);
    expect(allowedOrigin("http://localhost:3000")).toBe(true);
    expect(allowedOrigin("https://media.twilio.com")).toBe(true);
    expect(allowedOrigin("https://twilio.com.evil.example")).toBe(false);
    expect(allowedOrigin("not a url")).toBe(false);
  });
});

describe("TwiML", () => {
  it("connects the call to its own media stream URL, or says sorry and hangs up", () => {
    expect(twilioStreamUrl("https://voice.salon.test/", "tok 1")).toBe("wss://voice.salon.test/ws/twilio-media/tok%201");
    expect(twilioStreamUrl("http://localhost:3003", "t")).toBe("ws://localhost:3003/ws/twilio-media/t");
    expect(connectStreamTwiml("wss://v.test/ws/twilio-media/a&b")).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="wss://v.test/ws/twilio-media/a&amp;b" /></Connect></Response>');
    expect(unavailableTwiml()).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Say>We are unable to take your call at the moment.</Say><Hangup/></Response>');
    expect(escapeXml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;");
  });
});
