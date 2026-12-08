// Phone audio to and from the voice agent: Twilio Media Streams and Exotel's AgentStream (PLAN.md §2B "media-stream …
// port as is"; review log #74, step 3). Ported from ai-agent-platform (commit 00bfc6a) apps/api/src/modules/media-stream
// (media-stream.gateway.ts, media-stream.service.ts, media-stream.types.ts).
// Twilio opens a WebSocket to /ws/twilio-media, signed with X-Twilio-Signature over the stream URL (no form fields);
// Exotel opens /ws/exotel-media with `?token=` (it doesn't sign; see twiml.ts). An Origin, if any, must be the
// provider's or local. Events come as JSON: `connected`, `start` (streamSid, callSid), `media` (Twilio: base64 µ-law;
// Exotel: base64 16-bit PCM, converted as the agent does), `dtmf`, `mark`, `stop`; Exotel's are read into Twilio's
// shape first (normalizeExotelMediaEvent). We send `media` (the agent's audio) and `clear` (the caller talked over it),
// dropping agent audio rather than queueing it when the socket is backed up.
// Changed from the agent: the `ws` library does the WebSocket handshake and framing (the agent wrote its own); the
// stream URL's last path segment is the call's one-time token (twiml.ts), which says which salon and account the call
// is on, and so which secret checks it.
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { verifyTwilioSignature } from "@salon/channels";
import { WebSocket, WebSocketServer } from "ws";
import type { CallLeg } from "../realtime/call";
import { pcm16leBase64ToPcmuBase64, pcmuBase64ToPcm16leBase64 } from "./mulaw";
import { EXOTEL_MEDIA_PATH, exotelStreamToken, TWILIO_MEDIA_PATH, twilioStreamUrl } from "./twiml";

export type MediaProvider = "twilio" | "exotel";
/** Who carries a call's audio: a phone provider, or the dashboard's browser test call (telephony/browser-test.ts). */
export type CallProvider = MediaProvider | "browser";

/** What a running call takes from the phone. */
export interface StreamCall {
  media(payload: string): void;
  stop(reason: string): Promise<void> | void;
}

/** What the media stream needs to know about the call a token names. */
export interface StreamSession {
  /** Twilio: the account's auth token (signs the stream URL). Exotel: the account's webhook secret or API token. */
  secret: string;
  /** Starts the call once the provider says which call this is. `leg` is the phone side (µ-law, whatever the line). */
  begin(info: { provider: CallProvider; streamSid: string; callSid: string }, leg: CallLeg): Promise<StreamCall>;
}

export interface MediaStreamOptions {
  /** The service's public base URL (https://voice.example.com): Twilio signs the stream URL built from it. */
  publicBaseUrl: string;
  /** The call a token names on that provider, or null (unknown, used or expired). */
  session(provider: MediaProvider, token: string): Promise<StreamSession | null>;
  maxBufferedAudioPackets?: number;
  maxBufferedAudioBytes?: number;
  /** A stream that hasn't sent `start` by then is closed (default START_WITHIN_MS). */
  startWithinMs?: number;
  log?: (msg: string) => void;
}

/**
 * Twilio and Exotel send `connected` and `start` as soon as the stream opens (a few milliseconds); a socket still
 * silent after 10 s isn't a call, and would otherwise stay open for good holding its token's call. The browser test
 * call has the same limit (its page sends `start` on open).
 */
export const START_WITHIN_MS = 10_000;

/** Copied from the agent's media-stream.gateway.ts (isAllowedOrigin). */
export function allowedOrigin(origin: string | undefined, provider: MediaProvider): boolean {
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1" || (provider === "twilio" && host.endsWith(".twilio.com")) || (provider === "exotel" && host.endsWith(".exotel.com"));
  } catch {
    return false;
  }
}

/** The agent's secureCompare (exotel-signature.service.ts). */
function sameToken(left: string, right: string): boolean {
  const a = Buffer.from(left.replace(/^sha256=/i, ""));
  const b = Buffer.from(right.replace(/^sha256=/i, ""));
  return a.length === b.length && timingSafeEqual(a, b);
}

type Rec = Record<string, unknown>;
const recordFrom = (v: unknown): Rec | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null);
const stringFrom = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);

/** Exotel's events in Twilio's shape. Copied from the agent's normalizeExotelMediaEvent. */
export function normalizeExotelMediaEvent(event: unknown, connectionId: string): Rec {
  const source = recordFrom(event);
  if (!source) return {};
  const eventName = stringFrom(source.event ?? source.Event ?? source.type) ?? "";
  if (eventName === "connected") return { event: "connected" };
  if (eventName === "start") {
    const start = recordFrom(source.start) ?? source;
    const streamSid = stringFrom(start.streamSid ?? start.stream_sid ?? source.streamSid ?? source.stream_sid) ?? connectionId;
    const callSid = stringFrom(start.callSid ?? start.call_sid ?? start.CallSid ?? source.CallSid ?? source.call_sid) ?? streamSid;
    return { event: "start", streamSid, start: { streamSid, callSid, tracks: ["inbound"], mediaFormat: { encoding: "audio/pcmu", sampleRate: 8000, channels: 1 } } };
  }
  if (eventName === "media") {
    const media = recordFrom(source.media) ?? source;
    const payload = stringFrom(media.payload);
    return {
      event: "media",
      streamSid: stringFrom(source.streamSid ?? source.stream_sid ?? media.streamSid ?? media.stream_sid) ?? connectionId,
      media: { track: "inbound", payload: payload ? pcm16leBase64ToPcmuBase64(payload) : "" },
    };
  }
  if (eventName === "dtmf") return { event: "dtmf", streamSid: connectionId };
  if (eventName === "stop") return { event: "stop", streamSid: stringFrom(source.streamSid ?? source.stream_sid) ?? connectionId, stop: {} };
  return { event: eventName };
}

/** Our events in Exotel's shape: audio as 16-bit PCM, no streamSid on media. Copied from the agent's toExotelOutboundEvent. */
export function toExotelOutboundEvent(event: Rec): Rec {
  if (event.event !== "media") return event;
  const payload = stringFrom(recordFrom(event.media)?.payload);
  return { event: "media", media: { payload: payload ? pcmuBase64ToPcm16leBase64(payload) : "" } };
}

const refuse = (socket: Duplex, status: string) => {
  socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
  socket.destroy();
};

let connections = 0;

/** Listens for Twilio's and Exotel's media WebSockets on the HTTP server. Returns a function that stops listening. */
export function attachMediaStreams(server: Server, o: MediaStreamOptions): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  const log = o.log ?? (() => undefined);

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "", "http://localhost");
    const provider: MediaProvider | null = url.pathname.startsWith(`${TWILIO_MEDIA_PATH}/`) ? "twilio" : url.pathname.startsWith(`${EXOTEL_MEDIA_PATH}/`) ? "exotel" : null;
    if (!provider) return;
    const token = decodeURIComponent(url.pathname.slice((provider === "twilio" ? TWILIO_MEDIA_PATH : EXOTEL_MEDIA_PATH).length + 1));
    if (!allowedOrigin(req.headers.origin, provider)) return refuse(socket, "403 Forbidden");
    void (async () => {
      const session = token && !token.includes("/") ? await o.session(provider, token).catch(() => null) : null;
      let ok = false;
      if (session && provider === "twilio") {
        const sig = req.headers["x-twilio-signature"];
        ok = verifyTwilioSignature(session.secret, twilioStreamUrl(o.publicBaseUrl, token), {}, Array.isArray(sig) ? sig[0] : sig);
      } else if (session && session.secret) {
        const given = url.searchParams.get("token");
        ok = Boolean(given && sameToken(given, exotelStreamToken(session.secret, token)));
      }
      if (!session || !ok) {
        log(`Rejected an unauthenticated ${provider} media WebSocket.`);
        return refuse(socket, "403 Forbidden");
      }
      wss.handleUpgrade(req, socket, head, (ws) => serveMediaStream(ws, provider, session, o));
    })();
  };

  server.on("upgrade", onUpgrade);
  return () => {
    server.off("upgrade", onUpgrade);
    for (const c of wss.clients) c.terminate();
    wss.close();
  };
}

/**
 * One connected media WebSocket: the provider's `start` begins the call, `media` is the caller's audio, `stop` (or the
 * socket closing) ends it; the call's audio goes back as `media` and `clear`. Shared by the phone providers' streams and
 * the browser test call (browser-test.ts), whose frames are Twilio's.
 */
export function serveMediaStream(ws: WebSocket, provider: CallProvider, session: StreamSession, o: Pick<MediaStreamOptions, "maxBufferedAudioPackets" | "maxBufferedAudioBytes" | "startWithinMs" | "log"> = {}): void {
  const log = o.log ?? (() => undefined);
  const startTimer = setTimeout(() => {
    if (!call) ws.close(1008, "The stream wasn't started.");
  }, o.startWithinMs ?? START_WITHIN_MS);
  startTimer.unref?.();
  const connectionId = `media_${++connections}`;
  let streamSid: string | undefined;
  let call: StreamCall | undefined;
  let pending = 0;
  let queue: Promise<void> = Promise.resolve();
  const maxPackets = o.maxBufferedAudioPackets ?? 100;
  const maxBytes = o.maxBufferedAudioBytes ?? 65_536;
  const out = (e: Rec, done?: () => void) => ws.send(JSON.stringify(provider === "exotel" ? toExotelOutboundEvent(e) : e), done);

  const leg: CallLeg = {
    play(payload) {
      if (ws.readyState !== WebSocket.OPEN || !streamSid) return false;
      if (pending >= maxPackets || ws.bufferedAmount >= maxBytes) return false;
      pending += 1;
      out({ event: "media", streamSid, media: { payload } }, () => {
        pending = Math.max(0, pending - 1);
      });
      return true;
    },
    clear() {
      if (ws.readyState === WebSocket.OPEN && streamSid) out({ event: "clear", streamSid });
    },
    hangUp() {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, "Call ended.");
    },
  };

  const handle = async (raw: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      ws.close(1003, "Invalid media frame");
      return;
    }
    const e = (provider === "exotel" ? normalizeExotelMediaEvent(parsed, connectionId) : (recordFrom(parsed) ?? {})) as {
      event?: string;
      start?: { streamSid?: string; callSid?: string };
      media?: { payload?: string; track?: string };
    };
    switch (e.event) {
      case "start":
        if (call || !e.start?.streamSid || !e.start.callSid) return;
        clearTimeout(startTimer);
        streamSid = e.start.streamSid;
        call = await session.begin({ provider, streamSid, callSid: e.start.callSid }, leg);
        return;
      case "media":
        if (e.media?.payload && (!e.media.track || e.media.track === "inbound")) call?.media(e.media.payload);
        return;
      case "stop":
        await call?.stop("caller_hung_up");
        call = undefined;
        ws.close(1000, "Stream stopped.");
        return;
      default:
        // connected, dtmf, mark: nothing to do (as the agent).
        return;
    }
  };

  ws.on("message", (data) => {
    queue = queue.then(() => handle(data.toString())).catch((err: unknown) => {
      log(`${provider} media event failed: ${err instanceof Error ? err.message : String(err)}`);
      ws.close(1011, "Call failed.");
    });
  });
  ws.on("close", () => {
    clearTimeout(startTimer);
    void queue.finally(() => call?.stop("stream_closed"));
  });
  ws.on("error", () => ws.terminate());
}
