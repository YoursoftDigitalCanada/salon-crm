// The dashboard's browser test call (PLAN.md §5 WS `/ws/browser-test`, §2A "a preview/test call from the browser";
// review log #74, step 6): a salon owner or manager talks to the salon's AI receptionist from Settings, with the
// browser's microphone instead of a phone. Neither the AI calling agent (ai-agent-platform, commit 00bfc6a) nor Pronto
// has one, so this is ours, built from the phone path: the URL's last segment is the ticket the API signed for this
// call (@salon/server-kit browser-test-token.ts, checked by IncomingCalls.browserSession), and once in, the socket is
// served by the phone streams' own loop (media-streams.ts `serveMediaStream`) in Twilio's frame shapes:
//   browser → us: {"event":"start","start":{"streamSid":"<any id>","callSid":"<the call id the API returned>"}},
//                 {"event":"media","media":{"payload":"<base64 µ-law, 8 kHz mono>"}}, {"event":"stop"}
//   us → browser: {"event":"media","streamSid":…,"media":{"payload":…}}, {"event":"clear","streamSid":…} (as Twilio's),
//                 and two of ours, as a phone line has no need of them: {"event":"started","streamSid":…} once the AI is
//                 on the call, and {"event":"stop","reason":…} just before we close the socket (the AI ended the call,
//                 it failed, or the time limit was reached).
// Checks before the WebSocket is accepted (refused with 403, nothing started): the page's Origin must be one of the
// dashboard's (CORS_ORIGINS; browsers always send one), and the ticket must be genuine, unexpired, for a browser call of
// that salon that is still ringing. A socket that doesn't send `start` within 10 s is closed (media-streams.ts
// START_WITHIN_MS). A test call is cut off after 10 minutes (BROWSER_TEST_MAX_MS, ended as "max_duration"): long
// enough for any booking conversation, short enough that a forgotten tab doesn't keep a live OpenAI Realtime session running up cost (to be confirmed with the
// salons' usage once calls are metered, Phase 13).
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { BROWSER_TEST_PATH } from "@salon/server-kit";
import { WebSocket, WebSocketServer } from "ws";
import type { CallLeg } from "../realtime/call";
import { serveMediaStream, type StreamCall, type StreamSession } from "./media-streams";

export const BROWSER_TEST_MAX_MS = 10 * 60_000;

export interface BrowserTestOptions {
  /** The call a ticket names, or null (unknown, edited, expired, another salon's, or no longer ringing). */
  session(token: string): Promise<StreamSession | null>;
  /** The dashboard's origins (CORS_ORIGINS). */
  allowedOrigins: readonly string[];
  maxDurationMs?: number;
  startWithinMs?: number;
  log?: (msg: string) => void;
}

/** Is the page that opened the socket one of the dashboard's? Browsers always send Origin, so none is refused. */
export function dashboardOrigin(origin: string | undefined, allowed: readonly string[]): boolean {
  if (!origin) return false;
  return allowed.some((a) => a.replace(/\/$/, "") === origin.replace(/\/$/, ""));
}

const refuse = (socket: Duplex, status: string) => {
  socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
  socket.destroy();
};

/** Listens for browser test calls on the HTTP server. Returns a function that stops listening. */
export function attachBrowserTestCalls(server: Server, o: BrowserTestOptions): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  const log = o.log ?? (() => undefined);

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "", "http://localhost");
    if (!url.pathname.startsWith(`${BROWSER_TEST_PATH}/`)) return;
    if (!dashboardOrigin(req.headers.origin, o.allowedOrigins)) {
      log("Rejected a browser test call from another origin.");
      return refuse(socket, "403 Forbidden");
    }
    let token = "";
    try {
      token = decodeURIComponent(url.pathname.slice(BROWSER_TEST_PATH.length + 1));
    } catch {
      /* not a ticket */
    }
    void (async () => {
      const session = token && !token.includes("/") ? await o.session(token).catch(() => null) : null;
      if (!session) {
        log("Rejected a browser test call without a valid ticket.");
        return refuse(socket, "403 Forbidden");
      }
      wss.handleUpgrade(req, socket, head, (ws) => serve(ws, session));
    })();
  };

  const serve = (ws: WebSocket, session: StreamSession) => {
    const send = (e: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(e));
    };
    let limit: NodeJS.Timeout | undefined;
    ws.on("close", () => clearTimeout(limit));
    const browser: StreamSession = {
      secret: "",
      begin: async (info, leg) => {
        // The browser hears why the call ended before the socket closes.
        const line: CallLeg = {
          play: (p) => leg.play(p),
          clear: () => leg.clear(),
          hangUp: (reason) => {
            send({ event: "stop", reason });
            return leg.hangUp(reason);
          },
        };
        const call: StreamCall = await session.begin(info, line);
        send({ event: "started", streamSid: info.streamSid });
        // Closed while the AI was starting: the stream's close stops the call, and there is nothing to time.
        if (ws.readyState === WebSocket.OPEN)
          limit = setTimeout(() => void Promise.resolve(call.stop("max_duration")).finally(() => line.hangUp("max_duration")), o.maxDurationMs ?? BROWSER_TEST_MAX_MS);
        limit?.unref?.();
        return {
          media: (p) => call.media(p),
          stop: async (reason) => {
            clearTimeout(limit);
            await call.stop(reason);
          },
        };
      },
    };
    serveMediaStream(ws, "browser", browser, { log, startWithinMs: o.startWithinMs });
  };

  server.on("upgrade", onUpgrade);
  return () => {
    server.off("upgrade", onUpgrade);
    for (const c of wss.clients) c.terminate();
    wss.close();
  };
}
