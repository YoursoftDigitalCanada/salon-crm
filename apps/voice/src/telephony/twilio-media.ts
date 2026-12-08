// Twilio Media Streams: the phone call's audio to and from the voice agent (PLAN.md §2B "media-stream … port as
// is"; review log #74, step 3). Ported from ai-agent-platform (commit 00bfc6a) apps/api/src/modules/media-stream
// (media-stream.gateway.ts, media-stream.service.ts, media-stream.types.ts): Twilio opens a WebSocket to
// /ws/twilio-media, signed with X-Twilio-Signature over the stream URL (no form fields); an Origin, if any, must be
// Twilio's or local; events come as JSON: `connected`, `start` (streamSid, callSid), `media` (base64 µ-law, 8 kHz),
// `dtmf`, `mark`, `stop`. We send `media` (the agent's audio) and `clear` (the caller talked over it), dropping agent
// audio rather than queueing it when the socket is backed up. Changed from the agent: the `ws` library does the
// WebSocket handshake and framing (the agent wrote its own); the stream URL's last path segment is the call's one-time
// token (twiml.ts), which says which salon and Twilio account the call is on, and so which auth token signs it.
// Exotel comes next, in the same shape.
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { verifyTwilioSignature } from "@salon/channels";
import { WebSocket, WebSocketServer } from "ws";
import type { CallLeg } from "../realtime/call";
import { TWILIO_MEDIA_PATH, twilioStreamUrl } from "./twiml";

/** What a running call takes from the phone. */
export interface StreamCall {
  media(payload: string): void;
  stop(reason: string): Promise<void> | void;
}

/** What the media stream needs to know about the call a token names. */
export interface StreamSession {
  /** The Twilio account's auth token, to check the signature. */
  authToken: string;
  /** Starts the call once Twilio says which call this is. `leg` is the phone side. */
  begin(info: { streamSid: string; callSid: string }, leg: CallLeg): Promise<StreamCall>;
}

export interface TwilioMediaOptions {
  /** The service's public base URL (https://voice.example.com): Twilio signs the stream URL built from it. */
  publicBaseUrl: string;
  /** The call a token names, or null (unknown, used or expired). */
  session(token: string): Promise<StreamSession | null>;
  maxBufferedAudioPackets?: number;
  maxBufferedAudioBytes?: number;
  log?: (msg: string) => void;
}

/** Copied from the agent's media-stream.gateway.ts (isAllowedOrigin), Twilio only. */
export function allowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1" || host.endsWith(".twilio.com");
  } catch {
    return false;
  }
}

const refuse = (socket: Duplex, status: string) => {
  socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
  socket.destroy();
};

/** Listens for Twilio's media WebSockets on the HTTP server. Returns a function that stops listening. */
export function attachTwilioMedia(server: Server, o: TwilioMediaOptions): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  const log = o.log ?? (() => undefined);

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (!path.startsWith(`${TWILIO_MEDIA_PATH}/`)) return;
    const token = decodeURIComponent(path.slice(TWILIO_MEDIA_PATH.length + 1));
    if (!allowedOrigin(req.headers.origin)) return refuse(socket, "403 Forbidden");
    void (async () => {
      const session = token && !token.includes("/") ? await o.session(token).catch(() => null) : null;
      const sig = req.headers["x-twilio-signature"];
      const signature = Array.isArray(sig) ? sig[0] : sig;
      if (!session || !verifyTwilioSignature(session.authToken, twilioStreamUrl(o.publicBaseUrl, token), {}, signature)) {
        log("Rejected an unauthenticated Twilio media WebSocket.");
        return refuse(socket, "403 Forbidden");
      }
      wss.handleUpgrade(req, socket, head, (ws) => run(ws, session));
    })();
  };

  const run = (ws: WebSocket, session: StreamSession) => {
    let streamSid: string | undefined;
    let call: StreamCall | undefined;
    let pending = 0;
    let queue: Promise<void> = Promise.resolve();
    const maxPackets = o.maxBufferedAudioPackets ?? 100;
    const maxBytes = o.maxBufferedAudioBytes ?? 65_536;

    const leg: CallLeg = {
      play(payload) {
        if (ws.readyState !== WebSocket.OPEN || !streamSid) return false;
        if (pending >= maxPackets || ws.bufferedAmount >= maxBytes) return false;
        pending += 1;
        ws.send(JSON.stringify({ event: "media", streamSid, media: { payload } }), () => {
          pending = Math.max(0, pending - 1);
        });
        return true;
      },
      clear() {
        if (ws.readyState === WebSocket.OPEN && streamSid) ws.send(JSON.stringify({ event: "clear", streamSid }));
      },
      hangUp() {
        if (ws.readyState === WebSocket.OPEN) ws.close(1000, "Call ended.");
      },
    };

    const handle = async (raw: string) => {
      let e: { event?: string; start?: { streamSid?: string; callSid?: string }; media?: { payload?: string; track?: string }; streamSid?: string };
      try {
        e = JSON.parse(raw) as typeof e;
      } catch {
        ws.close(1003, "Invalid media frame");
        return;
      }
      switch (e.event) {
        case "connected":
        case "dtmf":
        case "mark":
          return;
        case "start":
          if (call || !e.start?.streamSid || !e.start.callSid) return;
          streamSid = e.start.streamSid;
          call = await session.begin({ streamSid, callSid: e.start.callSid }, leg);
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
          return;
      }
    };

    ws.on("message", (data) => {
      queue = queue.then(() => handle(data.toString())).catch((err: unknown) => {
        log(`Twilio media event failed: ${err instanceof Error ? err.message : String(err)}`);
        ws.close(1011, "Call failed.");
      });
    });
    ws.on("close", () => {
      void queue.finally(() => call?.stop("stream_closed"));
    });
    ws.on("error", () => ws.terminate());
  };

  server.on("upgrade", onUpgrade);
  return () => {
    server.off("upgrade", onUpgrade);
    for (const c of wss.clients) c.terminate();
    wss.close();
  };
}
