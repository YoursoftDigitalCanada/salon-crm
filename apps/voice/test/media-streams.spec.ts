// Phone audio streams (review log #74, step 3), against a local HTTP server and a ws client playing Twilio or Exotel:
// for Twilio, only a
// stream signed with the call's account auth token over its own URL is let in, `start` starts the call (the AI
// receptionist on the local OpenAI stand-in), the caller's audio reaches OpenAI, the agent's audio goes back as
// `media` frames, a barge-in sends `clear`, and `stop` ends the call. Exotel: the stream URL's token, its events read
// into Twilio's shape and its 16-bit audio converted both ways. Plus the TwiML that points Twilio at it.
import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { twilioSignature } from "@salon/channels";
import { callTools, type CallPort, ToolRegistry } from "@salon/ai-tools";
import { WebSocket } from "ws";
import { RealtimeCall } from "../src/realtime/call";
import { FAKE_AUDIO_FRAME, FakeRealtime } from "../src/realtime/fake-realtime";
import { allowedOrigin, attachMediaStreams, normalizeExotelMediaEvent, type StreamSession } from "../src/telephony/media-streams";
import { linear16ToUlaw, pcm16leBase64ToPcmuBase64, pcmuBase64ToPcm16leBase64, ulawToLinear16 } from "../src/telephony/mulaw";
import { connectStreamTwiml, escapeXml, exotelStreamUrl, twilioStreamUrl, unavailableTwiml } from "../src/telephony/twiml";

const AUTH = "twilio-auth-token-test";
const PUBLIC = "https://voice.salon.test";
const TOKEN = "tok_abc123";
const EXOTEL_SECRET = "exotel-secret-test";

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
let calls: Array<{ provider: string; callSid: string; streamSid: string; ends: string[]; call: RealtimeCall }>;

const session: StreamSession = {
  secret: AUTH,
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
  detach = attachMediaStreams(server, {
    publicBaseUrl: PUBLIC,
    session: async (provider, t) => (t !== TOKEN ? null : provider === "twilio" ? session : { ...session, secret: EXOTEL_SECRET }),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  detach();
  await new Promise<void>((r) => server.close(() => r()));
});

const signed = (token: string, authToken = AUTH) => ({ "x-twilio-signature": twilioSignature(authToken, twilioStreamUrl(PUBLIC, token), {}) });

function open(token: string, headers: Record<string, string>, path = `/ws/twilio-media/${token}`) {
  const ws = new WebSocket(`${base}${path}`, { headers });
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
    expect(calls.map((c) => [c.provider, c.callSid, c.streamSid])).toEqual([["twilio", "CA1", "MZ1"]]);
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
    detach = attachMediaStreams(server, { publicBaseUrl: PUBLIC, session: async () => session, maxBufferedAudioPackets: 0 });
    const t = open(TOKEN, signed(TOKEN));
    await t.opened;
    t.send({ event: "start", start: { streamSid: "MZ3", callSid: "CA3" } });
    await until(() => calls.length === 1);
    await ai.idle();
    await new Promise((r) => setTimeout(r, 20));
    expect(t.got.filter((e) => e.event === "media")).toEqual([]);
    t.ws.close();
  });

  it("allows the provider's own and local origins only", () => {
    expect(allowedOrigin(undefined, "twilio")).toBe(true);
    expect(allowedOrigin("http://localhost:3000", "exotel")).toBe(true);
    expect(allowedOrigin("https://media.twilio.com", "twilio")).toBe(true);
    expect(allowedOrigin("https://media.twilio.com", "exotel")).toBe(false);
    expect(allowedOrigin("https://stream.exotel.com", "exotel")).toBe(true);
    expect(allowedOrigin("https://twilio.com.evil.example", "twilio")).toBe(false);
    expect(allowedOrigin("not a url", "twilio")).toBe(false);
  });
});

describe("Exotel media streams", () => {
  const exo = (token: string, secret = EXOTEL_SECRET) => exotelStreamUrl("http://x", token, secret).replace("ws://x", "");

  it("lets in only a stream whose URL token was made with the account's secret for this call", async () => {
    expect(await open(TOKEN, {}, `/ws/exotel-media/${TOKEN}`).opened).toBe(403);
    expect(await open(TOKEN, {}, exo(TOKEN, "wrong-secret")).opened).toBe(403);
    // Another call's token on this call's path.
    expect(await open(TOKEN, {}, `/ws/exotel-media/${TOKEN}?${exo("tok_other").split("?")[1]}`).opened).toBe(403);
    // A Twilio signature doesn't open an Exotel stream.
    expect(await open(TOKEN, signed(TOKEN), `/ws/exotel-media/${TOKEN}`).opened).toBe(403);
    expect(await open(TOKEN, { origin: "https://media.twilio.com" }, exo(TOKEN)).opened).toBe(403);
    const ok = open(TOKEN, { origin: "https://stream.exotel.com" }, exo(TOKEN));
    expect(await ok.opened).toBe("open");
    ok.ws.close();
  });

  it("runs the call in Exotel's shape: snake_case start, 16-bit audio both ways, clear, stop", async () => {
    const t = open(TOKEN, {}, exo(TOKEN));
    expect(await t.opened).toBe("open");
    t.send({ event: "connected" });
    t.send({ event: "start", sequence_number: 1, stream_sid: "ES1", start: { stream_sid: "ES1", call_sid: "EC1", media_format: { encoding: "base64", sample_rate: "8000" } } });
    await until(() => t.got.some((e) => e.event === "media"));
    expect(calls.map((c) => [c.provider, c.callSid, c.streamSid])).toEqual([["exotel", "EC1", "ES1"]]);
    // The agent's µ-law greeting arrives as 16-bit PCM (twice the bytes), with no streamSid, as Exotel takes it.
    const first = t.got.find((e) => e.event === "media")!;
    expect(Object.keys(first)).toEqual(["event", "media"]);
    expect(first.media.payload).toBe(pcmuBase64ToPcm16leBase64(FAKE_AUDIO_FRAME));
    expect(Buffer.from(first.media.payload, "base64")).toHaveLength(320);

    const pcm = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 5)), i * 2);
    t.send({ event: "media", stream_sid: "ES1", media: { chunk: 1, timestamp: "20", payload: pcm.toString("base64") } });
    await until(() => ai.audioIn.length === 1);
    expect(ai.audioIn).toEqual([pcm16leBase64ToPcmuBase64(pcm.toString("base64"))]);
    expect(Buffer.from(ai.audioIn[0]!, "base64")).toHaveLength(160);

    await ai.interrupt();
    await until(() => t.got.some((e) => e.event === "clear"));
    expect(t.got.find((e) => e.event === "clear")).toEqual({ event: "clear", streamSid: "ES1" });

    t.send({ event: "stop", stream_sid: "ES1", stop: { call_sid: "EC1", reason: "callended" } });
    expect(await t.closed).toBe(1000);
    await until(() => calls[0]!.call.isEnded);
  });

  it("reads Exotel's events as the agent did", () => {
    expect(normalizeExotelMediaEvent({ event: "start", start: { callSid: "C" } }, "conn")).toMatchObject({ event: "start", streamSid: "conn", start: { streamSid: "conn", callSid: "C" } });
    expect(normalizeExotelMediaEvent({ event: "start", stream_sid: "S" }, "conn")).toMatchObject({ start: { streamSid: "S", callSid: "S" } });
    expect(normalizeExotelMediaEvent({ event: "dtmf", digit: "5" }, "conn")).toEqual({ event: "dtmf", streamSid: "conn" });
    expect(normalizeExotelMediaEvent("nope", "conn")).toEqual({});
  });

  it("converts µ-law and 16-bit PCM as G.711 does", () => {
    expect(linear16ToUlaw(0)).toBe(0xff);
    expect(ulawToLinear16(0xff)).toBe(0);
    expect(ulawToLinear16(0x00)).toBe(-32124);
    expect(ulawToLinear16(0x80)).toBe(32124);
    // Within µ-law's step size after a round trip.
    for (const x of [-30000, -1000, -10, 10, 1000, 30000]) expect(Math.abs(ulawToLinear16(linear16ToUlaw(x)) - x)).toBeLessThanOrEqual(Math.max(8, Math.abs(x) / 16));
  });
});

describe("µ-law at the extremes", () => {
  it("clips full-scale 16-bit audio to µ-law's loudest codes, symmetrically, and every µ-law code survives a round trip", () => {
    // The loudest samples a microphone or Exotel can send: clipped to G.711's ±32124, never wrapped to the other sign.
    expect(linear16ToUlaw(32767)).toBe(0x80);
    expect(linear16ToUlaw(-32768)).toBe(0x00);
    expect(ulawToLinear16(linear16ToUlaw(32767))).toBe(32124);
    expect(ulawToLinear16(linear16ToUlaw(-32768))).toBe(-32124);
    expect(linear16ToUlaw(-1)).toBe(0x7f);
    // Decoding then encoding gives the same code for all 256 codes, except µ-law's "negative zero" (0x7f), which is silence (0xff).
    for (let code = 0; code < 256; code++) expect([code, linear16ToUlaw(ulawToLinear16(code))]).toEqual([code, code === 0x7f ? 0xff : code]);
  });

  it("converts an empty frame to an empty frame, and drops a dangling half sample instead of reading past the end", () => {
    expect(pcm16leBase64ToPcmuBase64("")).toBe("");
    expect(pcmuBase64ToPcm16leBase64("")).toBe("");
    // Three bytes of 16-bit audio: one whole sample (0x0201 = 513) and a stray byte.
    const out = Buffer.from(pcm16leBase64ToPcmuBase64(Buffer.from([0x01, 0x02, 0x03]).toString("base64")), "base64");
    expect([...out]).toEqual([linear16ToUlaw(513)]);
    // A full 20 ms phone frame (160 µ-law bytes) is 320 bytes of 16-bit audio, and back.
    const frame = Buffer.alloc(160, 0xff).toString("base64");
    const pcm = pcmuBase64ToPcm16leBase64(frame);
    expect(Buffer.from(pcm, "base64")).toHaveLength(320);
    expect(pcm16leBase64ToPcmuBase64(pcm)).toBe(frame);
  });
});

describe("TwiML", () => {
  it("connects the call to its own media stream URL, or says sorry and hangs up", () => {
    expect(twilioStreamUrl("https://voice.salon.test/", "tok 1")).toBe("wss://voice.salon.test/ws/twilio-media/tok%201");
    expect(twilioStreamUrl("http://localhost:3003", "t")).toBe("ws://localhost:3003/ws/twilio-media/t");
    expect(connectStreamTwiml("wss://v.test/ws/twilio-media/a&b")).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="wss://v.test/ws/twilio-media/a&amp;b" /></Connect></Response>');
    expect(exotelStreamUrl("https://voice.salon.test", "t1", "s")).toMatch(/^wss:\/\/voice\.salon\.test\/ws\/exotel-media\/t1\?token=[0-9a-f]{64}$/);
    expect(exotelStreamUrl("https://v", "t1", "s")).not.toBe(exotelStreamUrl("https://v", "t2", "s"));
    expect(unavailableTwiml()).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Say>We are unable to take your call at the moment.</Say><Hangup/></Response>');
    expect(escapeXml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;");
  });
});
