// One phone call between a caller and the salon's AI receptionist over OpenAI Realtime (PLAN.md §2O, §2B "realtime,
// media-stream, openai: port as is"; review log #74, step 2). Ported from ai-agent-platform (commit 00bfc6a)
// apps/api/src/modules/realtime: realtime.gateway.ts (`initialize`: connect, configure the session with session.update,
// greet (always, here: see start()), buffer the caller's first audio until the session is ready; `media`;
// `buildTurnDetection`; `toIsoLanguage`; `safetyIdentifier`) and realtime-event-processor.ts (`process`: one response at
// a time with the rest queued, barge-in that clears the phone's playback, cancels the response and truncates what the
// caller didn't hear, the caller's and the agent's words kept as a transcript, tool calls run once each with their
// outputs sent back, and end_call: one closing sentence, then hang up once its audio has played). Changed from the
// agent: no NestJS, metrics or database here: the tools are a ToolRegistry from @salon/ai-tools (the salon's
// CallPort, built by the caller of this class for one salon and one caller), and the transcript, tool runs and the
// end go to callbacks. The silence filler (`scheduleInputGapFill`) and the knowledge search tool come with later steps.
import { createHash } from "node:crypto";
import type { AiToolDefinition, ToolResult } from "@salon/ai-tools";
import type { RealtimeConnector, RealtimeSocket } from "./connector";
import { firstAudioSeconds, turnLatencySeconds } from "./metrics";
import { isActiveResponseConflict, isBenignCancellationError, type OpenAiRealtimeEvent, parseToolArguments, pcmuDurationMs } from "./events";

/** The voices the agent offers (its realtime.types.ts). */
export type RealtimeVoice = "alloy" | "echo" | "shimmer" | "verse" | "cedar" | "coral";

/** The phone side of the call (Twilio or Exotel media stream, or the browser test call). */
export interface CallLeg {
  /** Agent audio (base64 µ-law) to play to the caller; false when the leg couldn't take it. */
  play(payload: string): boolean;
  /** Stop what is playing (the caller talked over it). */
  clear(): void;
  /** Hang up (the agent finished, or the call failed). */
  hangUp(reason: string): Promise<void> | void;
}

export interface CallSetup {
  tenantId: string;
  callId: string;
  instructions: string;
  /** The greeting's instructions (the first response), when the call starts. */
  greeting: string;
  language: string;
  voice: RealtimeVoice;
  /** The salon's tools: a ToolRegistry, or the API's (calls/remote-tools.ts). */
  tools: { forModel(): AiToolDefinition[]; run(name: string, args: unknown, ctx: unknown): Promise<ToolResult> };
  transcriptionModel?: string;
  vad?: { mode: "semantic_vad"; eagerness?: "low" | "medium" | "high" | "auto" } | { mode: "server_vad"; threshold?: number; prefixPaddingMs?: number; silenceDurationMs?: number };
  maxStartupAudioPackets?: number;
}

export interface CallEvents {
  /** A finished turn of the caller ("caller") or the agent ("agent"). */
  onTranscript?(t: { speaker: "caller" | "agent"; text: string; at: Date }): void;
  /** The call ended, with why. */
  onEnd?(reason: string): void;
}

interface Playback {
  itemId: string;
  audioSentMs: number;
  firstWriteAt?: number;
}
type PendingResponse = { instructions?: string };

const CLOSING = "Say one brief, natural closing sentence to the customer. Do not ask another question and do not mention tools or call disconnection.";
const SPOKE_DURING_GREETING = "The caller spoke while the greeting was starting. Respond naturally to their latest message now. Keep it brief and helpful.";

/** Copied from the agent's realtime.gateway.ts. */
export function safetyIdentifier(tenantId: string, callId: string): string {
  return createHash("sha256").update(`${tenantId}:${callId}`).digest("hex");
}

/** Copied from the agent's realtime.gateway.ts: "hi-IN" → "hi". */
export function toIsoLanguage(language: string): string {
  return language.split("-")[0]?.toLowerCase() || "en";
}

/** Copied from the agent's realtime.gateway.ts (buildTurnDetection), with its defaults. */
export function turnDetection(vad: CallSetup["vad"]) {
  const common = { create_response: true, interrupt_response: true };
  if (vad?.mode !== "server_vad") return { type: "semantic_vad", eagerness: vad?.eagerness ?? "high", ...common };
  return { type: "server_vad", threshold: vad.threshold ?? 0.5, prefix_padding_ms: vad.prefixPaddingMs ?? 300, silence_duration_ms: vad.silenceDurationMs ?? 400, ...common };
}

export class RealtimeCall {
  private socket?: RealtimeSocket;
  private ready = false;
  private ended = false;
  private readonly startupAudio: string[] = [];
  private assistantText = "";
  private playback?: Playback;
  private activeResponse = false;
  private cancelling = false;
  private respondAfterSpeechStops?: PendingResponse;
  private pendingResponse?: PendingResponse;
  private sentResponse?: PendingResponse;
  private readonly processedToolCalls = new Set<string>();
  private endRequested = false;
  private endReason = "agent_ended";
  private endingResponse = false;
  private endTimer?: NodeJS.Timeout;
  private queue: Promise<void> = Promise.resolve();
  /** Turn timings (realtime/metrics.ts): when the call started, and when the caller last stopped speaking. */
  private startedAt?: number;
  private firstAudioSeen = false;
  private speechStoppedAt?: number;

  constructor(
    private readonly setup: CallSetup,
    private readonly leg: CallLeg,
    private readonly connect: RealtimeConnector,
    private readonly events: CallEvents = {},
    private readonly now: () => number = Date.now,
  ) {}

  /** Feeds the turn histograms on audio sent to the caller: the greeting's first, and the first after each end of speech. */
  private timeAudio() {
    const at = this.now();
    const language = this.setup.language || "unknown";
    try {
      if (!this.firstAudioSeen && this.startedAt !== undefined) {
        this.firstAudioSeen = true;
        firstAudioSeconds().observe({ language }, (at - this.startedAt) / 1000);
      }
      if (this.speechStoppedAt !== undefined) {
        turnLatencySeconds().observe({ language }, (at - this.speechStoppedAt) / 1000);
        this.speechStoppedAt = undefined;
      }
    } catch {
      /* a metric never stops a call */
    }
  }

  /** Opens the session, configures it, sends what the caller said meanwhile, and greets. */
  async start(): Promise<void> {
    this.startedAt = this.now();
    const socket = await this.connect(
      {
        // One event at a time, in order; a failure ends the call (the agent closed the socket with 1011).
        onEvent: (e) => {
          this.queue = this.queue.then(() => this.process(e)).catch((err: unknown) => this.fail(err instanceof Error ? err.message : "Realtime event processing failed."));
          return this.queue;
        },
        onClose: (reason) => void this.finish(`openai_closed: ${reason}`),
      },
      safetyIdentifier(this.setup.tenantId, this.setup.callId),
    );
    // The call ended (hung up, timed out) while the session was still opening: close it rather than leave a paid
    // session running that nothing would close.
    if (this.ended) {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      return;
    }
    this.socket = socket;
    const tools = this.setup.tools.forModel();
    this.socket.send({
      type: "session.update",
      session: {
        type: "realtime",
        output_modalities: ["audio"],
        instructions: this.setup.instructions,
        ...(tools.length ? { tools, tool_choice: "auto" } : {}),
        audio: {
          input: {
            format: { type: "audio/pcmu" },
            transcription: { model: this.setup.transcriptionModel ?? "gpt-4o-mini-transcribe", language: toIsoLanguage(this.setup.language) },
            turn_detection: turnDetection(this.setup.vad),
          },
          output: { format: { type: "audio/pcmu" }, voice: this.setup.voice },
        },
      },
    });
    this.ready = true;
    // Always greet. The agent skipped the greeting when any caller audio was buffered, but phone lines (and the
    // browser) send a frame every 20 ms from the start, silence included, so with a session that takes longer than
    // that to open (always, here: the agent pre-warmed its connections) the caller would never be greeted. A caller who
    // really does talk first is heard: their audio goes first, and talking over the greeting stops it (barge-in, then
    // SPOKE_DURING_GREETING).
    for (const p of this.startupAudio.splice(0)) this.socket.sendAudio(p);
    this.requestResponse({ instructions: this.setup.greeting });
  }

  /** Caller audio from the phone (base64 µ-law). Before the session is ready it waits, keeping the latest frames. */
  media(payload: string) {
    if (this.ended) return;
    if (!this.ready || !this.socket) {
      if (this.startupAudio.length >= (this.setup.maxStartupAudioPackets ?? 100)) this.startupAudio.shift();
      this.startupAudio.push(payload);
      return;
    }
    this.socket.sendAudio(payload);
  }

  /** The phone hung up (or the stream stopped). */
  async stop(reason = "caller_hung_up") {
    await this.finish(reason);
  }

  get isEnded() {
    return this.ended;
  }

  private send(event: Record<string, unknown>) {
    if (!this.socket) throw new Error("OpenAI Realtime session is not connected.");
    this.socket.send(event);
  }

  private async process(event: OpenAiRealtimeEvent) {
    if (this.ended) return;
    switch (event.type) {
      case "response.created":
        this.activeResponse = true;
        if (this.endRequested) this.endingResponse = true;
        this.sentResponse = undefined;
        this.assistantText = "";
        return;
      case "response.output_item.added":
      case "response.output_item.created":
        if (event.item?.id && event.item.type !== "function_call") this.playback = { itemId: event.item.id, audioSentMs: 0 };
        return;
      case "conversation.item.input_audio_transcription.completed": {
        const text = (event.transcript ?? "").trim();
        if (text) this.events.onTranscript?.({ speaker: "caller", text, at: new Date(this.now()) });
        return;
      }
      case "input_audio_buffer.speech_started":
        this.speechStoppedAt = undefined;
        this.bargeIn();
        return;
      case "input_audio_buffer.speech_stopped":
        this.speechStoppedAt = this.now();
        if (this.respondAfterSpeechStops) {
          const p = this.respondAfterSpeechStops;
          this.respondAfterSpeechStops = undefined;
          this.requestResponse(p);
        }
        return;
      case "response.output_text.delta":
      case "response.output_audio_transcript.delta":
        this.assistantText += event.delta ?? "";
        return;
      case "response.output_audio.delta":
      case "response.audio.delta":
        if (event.delta) {
          if (this.playback) this.playback.audioSentMs += pcmuDurationMs(event.delta);
          this.leg.play(event.delta);
          if (this.playback && this.playback.firstWriteAt === undefined) this.playback.firstWriteAt = this.now();
          this.timeAudio();
        }
        return;
      case "response.function_call_arguments.done":
        await this.toolCall({ callId: event.call_id, name: event.name, arguments: event.arguments });
        return;
      case "response.output_item.done":
        if (event.item?.type === "function_call") await this.toolCall({ callId: event.item.call_id, name: event.item.name, arguments: event.item.arguments });
        return;
      case "response.completed":
      case "response.done": {
        this.activeResponse = false;
        this.cancelling = false;
        const text = this.assistantText.trim();
        this.assistantText = "";
        if (text) this.events.onTranscript?.({ speaker: "agent", text, at: new Date(this.now()) });
        if (this.endingResponse) {
          this.endingResponse = false;
          this.scheduleEnd();
          this.playback = undefined;
          return;
        }
        this.playback = undefined;
        this.flushPending();
        return;
      }
      case "error":
        this.onError(event);
        return;
      default:
        return;
    }
  }

  private async toolCall(call: { callId?: string; name?: string; arguments?: string }) {
    if (!call.callId || !call.name) return;
    if (this.processedToolCalls.has(call.callId)) return;
    this.processedToolCalls.add(call.callId);
    const output = (o: unknown) => this.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: call.callId, output: JSON.stringify(o) } });
    if (call.name === "end_call") {
      // Approved here, always, as the agent does (realtime-event-processor.ts): the call must be able to end even when
      // the salon's side can't be reached. The salon's end (the CallPort's) is told too, best effort, so the outcome
      // is kept; it never throws (ToolRegistry / remote tools), and isn't waited for.
      void this.setup.tools.run("end_call", parseToolArguments(call.arguments), null).catch(() => undefined);
      output({ success: true, message: "Call completion approved." });
      this.endRequested = true;
      this.requestResponse({ instructions: CLOSING });
      return;
    }
    try {
      const r = await this.setup.tools.run(call.name, parseToolArguments(call.arguments), null);
      output({ success: r.success, message: r.message, data: r.data ?? null });
      // Putting the caller through: the agent's next words ("I'm putting you through") are its last; then the call ends
      // as "transferred" and the phone side dials the salon (receptionist.ts).
      if (call.name === "transfer_call" && r.success && (r.data as { result?: string } | undefined)?.result === "transferring") {
        this.endRequested = true;
        this.endReason = "transferred";
      }
    } catch {
      output({ success: false, message: "The tool is temporarily unavailable. Continue the conversation." });
    }
    this.requestResponse({});
  }

  /** Once the closing sentence has played (as far as we can tell: its audio length, 1.2 to 6 seconds), hang up. */
  private scheduleEnd() {
    if (this.endTimer) return;
    const p = this.playback;
    const elapsed = p?.firstWriteAt ? Math.max(0, this.now() - p.firstWriteAt) : 0;
    const remaining = Math.max(0, (p?.audioSentMs ?? 0) - elapsed);
    const delay = Math.min(6_000, Math.max(1_200, remaining + 700));
    this.endTimer = setTimeout(() => {
      this.endTimer = undefined;
      void this.finish(this.endReason);
    }, delay);
    this.endTimer.unref?.();
  }

  private onError(event: OpenAiRealtimeEvent) {
    const reason = event.error?.message ?? "OpenAI Realtime error.";
    if (isActiveResponseConflict(reason)) {
      if (this.sentResponse) this.pendingResponse = this.sentResponse;
      this.sentResponse = undefined;
      this.activeResponse = true;
      return;
    }
    if (isBenignCancellationError(reason)) {
      this.playback = undefined;
      this.activeResponse = false;
      this.cancelling = false;
      this.flushPending();
      return;
    }
    throw new Error(reason);
  }

  private requestResponse(response: PendingResponse) {
    if (this.activeResponse) {
      this.pendingResponse = response;
      return;
    }
    this.activeResponse = true;
    this.sentResponse = response;
    try {
      this.send({ type: "response.create", response: { output_modalities: ["audio"], ...(response.instructions ? { instructions: response.instructions } : {}) } });
    } catch (err) {
      this.activeResponse = false;
      this.sentResponse = undefined;
      throw err;
    }
  }

  private flushPending() {
    if (!this.pendingResponse || this.activeResponse) return;
    const p = this.pendingResponse;
    this.pendingResponse = undefined;
    this.requestResponse(p);
  }

  private bargeIn() {
    try {
      this.leg.clear();
    } catch {
      /* the phone's socket closed */
    }
    const p = this.playback;
    if ((this.activeResponse || p) && !this.cancelling) {
      if (!p && this.activeResponse) this.respondAfterSpeechStops = { instructions: SPOKE_DURING_GREETING };
      try {
        this.send({ type: "response.cancel" });
        this.cancelling = true;
      } catch {
        /* OpenAI's socket closed */
      }
    }
    if (!p) return;
    const elapsed = p.firstWriteAt ? Math.max(0, this.now() - p.firstWriteAt) : 0;
    try {
      this.send({ type: "conversation.item.truncate", item_id: p.itemId, content_index: 0, audio_end_ms: Math.floor(Math.min(elapsed, p.audioSentMs)) });
    } catch {
      /* OpenAI's socket closed */
    }
    this.playback = undefined;
  }

  private async fail(reason: string) {
    await this.finish(`failed: ${reason}`);
  }

  private async finish(reason: string) {
    if (this.ended) return;
    this.ended = true;
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = undefined;
    try {
      this.socket?.close();
    } catch {
      /* already closed */
    }
    try {
      await this.leg.hangUp(reason);
    } finally {
      this.events.onEnd?.(reason);
    }
  }
}
