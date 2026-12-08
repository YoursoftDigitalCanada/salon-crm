// A local stand-in for OpenAI Realtime (AI_MODE=fake), for tests and development: no key, no network. It answers
// the events a call sends with the events OpenAI sends back, in the shapes the agent's processor reads
// (realtime-event-processor.ts): session.update → session.created + session.updated; response.create → the next
// scripted turn, as response.created, output_item.added, audio and transcript deltas, response.done; a scripted tool
// call as a function_call item. `caller(text)` plays the caller speaking (speech_started, speech_stopped, the
// transcript and, as turn detection with create_response does, a new response). Review log #74.
import type { OpenAiRealtimeEvent } from "./events";
import type { RealtimeConnector, RealtimeHandlers, RealtimeSocket } from "./connector";

/** One response of the stand-in: words it says, or a tool it calls. */
/** `hold`: the agent is still talking (no response.done) until the caller interrupts it. */
export type FakeTurn = { say: string; hold?: boolean } | { tool: string; args: Record<string, unknown> };

/** 160 bytes of µ-law silence: 20 ms of audio, as a Twilio media frame. */
export const FAKE_AUDIO_FRAME = Buffer.alloc(160, 0xff).toString("base64");

export class FakeRealtime {
  readonly sent: Record<string, unknown>[] = [];
  readonly audioIn: string[] = [];
  private handlers?: RealtimeHandlers;
  private n = 0;
  /** Everything the stand-in does runs in order, after the call's send returns (as a socket would). */
  private work: Promise<void> = Promise.resolve();
  closed = false;
  safetyIdentifier?: string;

  constructor(private readonly script: FakeTurn[] = []) {}

  /** The connector a call uses: one stand-in, one call. */
  readonly connector: RealtimeConnector = async (handlers, safetyIdentifier) => {
    this.handlers = handlers;
    this.safetyIdentifier = safetyIdentifier;
    const socket: RealtimeSocket = {
      send: (event) => {
        if (this.closed) throw new Error("OpenAI Realtime session is not connected.");
        this.sent.push(event);
        void this.queue(() => this.answer(event));
      },
      sendAudio: (payload) => {
        if (this.closed) return false;
        this.audioIn.push(payload);
        return true;
      },
      close: () => {
        this.closed = true;
      },
    };
    return socket;
  };

  private queue(fn: () => Promise<void>) {
    this.work = this.work.then(() => new Promise<void>((r) => setImmediate(r))).then(fn);
    return this.work;
  }

  /** Waits until the stand-in has answered everything sent so far (and what that set off). */
  async idle() {
    let last: Promise<void> | undefined;
    while (last !== this.work) {
      last = this.work;
      await last;
      await new Promise<void>((r) => setImmediate(r));
    }
  }

  /** What the stand-in was asked to do, by type. */
  of(type: string) {
    return this.sent.filter((e) => e.type === type);
  }

  /** Adds turns to the script. */
  then(...turns: FakeTurn[]) {
    this.script.push(...turns);
  }

  private async emit(e: OpenAiRealtimeEvent) {
    await this.handlers?.onEvent(e);
  }

  private async answer(event: Record<string, unknown>) {
    if (event.type === "session.update") {
      await this.emit({ type: "session.created", session: { id: "sess_fake" } });
      await this.emit({ type: "session.updated" });
    } else if (event.type === "response.create") {
      await this.respond();
    } else if (event.type === "response.cancel") {
      await this.emit({ type: "response.done", response: { id: "resp_cancelled" } });
    }
  }

  private async respond() {
    const turn = this.script.shift();
    const id = `resp_${++this.n}`;
    await this.emit({ type: "response.created", response: { id } });
    if (!turn) {
      await this.emit({ type: "response.done", response: { id } });
      return;
    }
    if ("say" in turn) {
      await this.emit({ type: "response.output_item.added", item: { id: `item_${this.n}`, type: "message", role: "assistant" } });
      await this.emit({ type: "response.output_audio.delta", delta: FAKE_AUDIO_FRAME });
      await this.emit({ type: "response.output_audio_transcript.delta", delta: turn.say });
      if (turn.hold) return;
      await this.emit({ type: "response.done", response: { id, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
    } else {
      const callId = `call_${this.n}`;
      await this.emit({ type: "response.output_item.done", item: { id: `item_${this.n}`, type: "function_call", call_id: callId, name: turn.tool, arguments: JSON.stringify(turn.args) } });
      await this.emit({ type: "response.done", response: { id } });
    }
  }

  /** The caller says something: OpenAI hears it, transcribes it and answers (turn detection's create_response). */
  async caller(text: string) {
    await this.queue(async () => {
      await this.emit({ type: "input_audio_buffer.speech_started" });
      await this.emit({ type: "input_audio_buffer.speech_stopped", audio_end_ms: 1000 });
      await this.emit({ type: "conversation.item.input_audio_transcription.completed", transcript: text });
      await this.respond();
    });
    await this.idle();
  }

  /** The caller starts talking over the agent (barge-in). */
  async interrupt() {
    await this.queue(() => this.emit({ type: "input_audio_buffer.speech_started" }));
    await this.idle();
  }

  /** OpenAI reports an error. */
  async error(message: string) {
    await this.queue(() => this.emit({ type: "error", error: { message } }));
    await this.idle();
  }

  /** OpenAI hangs up. */
  drop(reason = "OpenAI socket closed.") {
    this.closed = true;
    this.handlers?.onClose(reason);
  }
}
