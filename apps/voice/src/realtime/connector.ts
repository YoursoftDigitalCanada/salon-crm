// The connection to OpenAI Realtime for one call. Copied from ai-agent-platform (commit 00bfc6a)
// apps/api/src/modules/realtime/realtime-connection-manager.ts: one WebSocket per call to
// wss://api.openai.com/v1/realtime?model=…, with the key and an OpenAI-Safety-Identifier header, 10 seconds to open,
// events as JSON, and caller audio dropped (not queued) when the socket is backed up, so the agent never answers
// stale speech. Without NestJS or its metrics; review log #74. A call talks to a RealtimeSocket, so tests and local
// development use the stand-in (fake-realtime.ts) instead.
import WebSocket from "ws";
import type { OpenAiRealtimeEvent } from "./events";

export interface RealtimeSocket {
  send(event: Record<string, unknown>): void;
  /** Caller audio (base64 µ-law); false when dropped. */
  sendAudio(payload: string): boolean;
  close(): void;
}

export interface RealtimeHandlers {
  onEvent(event: OpenAiRealtimeEvent): void | Promise<void>;
  onClose(reason: string): void;
}

export type RealtimeConnector = (handlers: RealtimeHandlers, safetyIdentifier: string) => Promise<RealtimeSocket>;

export interface OpenAiRealtimeOptions {
  apiKey: string;
  model: string;
  maxBufferedAudioPackets?: number;
  maxBufferedAudioBytes?: number;
  timeoutMs?: number;
  url?: string;
}

export function openAiRealtime(o: OpenAiRealtimeOptions): RealtimeConnector {
  return (handlers, safetyIdentifier) =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(`${o.url ?? "wss://api.openai.com/v1/realtime"}?model=${encodeURIComponent(o.model)}`, {
        headers: { Authorization: `Bearer ${o.apiKey}`, "OpenAI-Safety-Identifier": safetyIdentifier },
      });
      let pending = 0;
      const maxPackets = o.maxBufferedAudioPackets ?? 100;
      const maxBytes = o.maxBufferedAudioBytes ?? 65_536;
      const timeout = setTimeout(() => {
        socket.terminate();
        reject(new Error("OpenAI Realtime connection timed out."));
      }, o.timeoutMs ?? 10_000);
      socket.once("open", () => {
        clearTimeout(timeout);
        resolve({
          send: (event) => {
            if (socket.readyState !== WebSocket.OPEN) throw new Error("OpenAI Realtime session is not connected.");
            socket.send(JSON.stringify(event));
          },
          sendAudio: (payload) => {
            if (socket.readyState !== WebSocket.OPEN || pending >= maxPackets || socket.bufferedAmount >= maxBytes) return false;
            pending += 1;
            socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: payload }), () => {
              pending = Math.max(0, pending - 1);
            });
            return true;
          },
          close: () => {
            if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(1000, "Call ended.");
          },
        });
      });
      socket.on("message", (data) => {
        let event: OpenAiRealtimeEvent;
        try {
          event = JSON.parse(data.toString()) as OpenAiRealtimeEvent;
        } catch {
          return;
        }
        void Promise.resolve(handlers.onEvent(event)).catch(() => socket.close(1011, "Realtime event processing failed."));
      });
      socket.once("error", () => {
        clearTimeout(timeout);
        if (socket.readyState !== WebSocket.OPEN) reject(new Error("OpenAI Realtime connection failed."));
      });
      socket.once("close", (_code, reason) => {
        clearTimeout(timeout);
        handlers.onClose(reason.toString() || "OpenAI socket closed.");
      });
    });
}
