// A call with the AI receptionist over OpenAI Realtime (review log #74, step 2), against the local stand-in
// (fake-realtime.ts) and the real tool registry with a fake salon port: the session is set up as the agent did, the
// agent greets, hears the caller, runs the salon's tools once each, stops when talked over, and ends the call with a
// closing sentence.
import { callTools, type CallPort, ToolRegistry } from "@salon/ai-tools";
import { type CallLeg, RealtimeCall, safetyIdentifier, turnDetection } from "../src/realtime/call";
import { FAKE_AUDIO_FRAME, FakeRealtime, type FakeTurn } from "../src/realtime/fake-realtime";

const S1 = "11111111-1111-4111-8111-111111111111";

function salon(over: Partial<CallPort> = {}) {
  const did: unknown[] = [];
  const port: CallPort = {
    services: async () => ({ currency: "CAD", allowAnyStaff: true, services: [{ id: S1, name: "Cut", durationMin: 30, price: "40.00", staff: [] }] }),
    times: async (d) => ({ date: d.date, times: [{ startsAt: "2026-12-15T15:00:00.000Z", time: "10:00" }] }),
    book: async (d) => (did.push(["book", d]), { ref: "AB12CD", status: "confirmed", when: "Tue 15 Dec, 10:00", services: "Cut", staff: null, manageUrl: "https://book.test/m" }),
    bookings: async () => [],
    cancel: async () => ({ result: "not_found" }),
    info: async () => ({ name: "Salon" }),
    caller: async () => ({ firstName: "Priya", lastName: null, visits: 3, lastVisit: null, lastServices: "Cut", lastStaff: null, upcoming: 0 }),
    reschedule: async () => ({ result: "not_found" }),
    confirm: async () => ({ result: "not_found" }),
    waitlist: async () => ({ ref: "W1" }),
    feedback: async () => ({ saved: true, followUp: false }),
    sendLink: async () => ({ sent: true, channel: "whatsapp" }),
    takeMessage: async () => ({ taskId: "t" }),
    transfer: async () => ({ result: "no_number" }),
    end: async (reason) => void did.push(["end", reason]),
    ...over,
  };
  return { did, tools: new ToolRegistry<unknown>(callTools(port)) };
}

function phone() {
  const played: string[] = [];
  let clears = 0;
  const hangups: string[] = [];
  const leg: CallLeg = {
    play: (p) => (played.push(p), true),
    clear: () => void clears++,
    hangUp: (r) => void hangups.push(r),
  };
  return { leg, played, hangups, clears: () => clears };
}

async function call(script: FakeTurn[], over: Partial<CallPort> = {}) {
  const ai = new FakeRealtime(script);
  const s = salon(over);
  const p = phone();
  const transcript: string[] = [];
  const ends: string[] = [];
  const c = new RealtimeCall(
    { tenantId: "t-1", callId: "c-1", instructions: "You are the receptionist of Salon.", greeting: "Greet the caller.", language: "hi-IN", voice: "coral", tools: s.tools },
    p.leg,
    ai.connector,
    { onTranscript: (t) => transcript.push(`${t.speaker}: ${t.text}`), onEnd: (r) => ends.push(r) },
  );
  return { ai, c, ...s, ...p, transcript, ends };
}

describe("a call with the AI receptionist", () => {
  it("sets the session up as the agent did, with the salon's tools, and greets", async () => {
    const t = await call([{ say: "Hello, Salon here. How can I help?" }]);
    await t.c.start();
    await t.ai.idle();
    const [update] = t.ai.of("session.update") as Array<{ session: Record<string, any> }>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(update!.session).toMatchObject({
      type: "realtime",
      output_modalities: ["audio"],
      instructions: "You are the receptionist of Salon.",
      tool_choice: "auto",
      audio: {
        input: { format: { type: "audio/pcmu" }, transcription: { model: "gpt-4o-mini-transcribe", language: "hi" }, turn_detection: { type: "semantic_vad", eagerness: "high", create_response: true, interrupt_response: true } },
        output: { format: { type: "audio/pcmu" }, voice: "coral" },
      },
    });
    expect(update!.session.tools.map((x: { name: string }) => x.name)).toContain("transfer_call");
    expect(update!.session.tools.map((x: { name: string }) => x.name)).toContain("end_call");
    expect(t.ai.of("response.create")[0]).toEqual({ type: "response.create", response: { output_modalities: ["audio"], instructions: "Greet the caller." } });
    expect(t.played).toEqual([FAKE_AUDIO_FRAME]);
    expect(t.transcript).toEqual(["agent: Hello, Salon here. How can I help?"]);
    // The salon and call are not sent to OpenAI as they are: a hash.
    expect(t.ai.safetyIdentifier).toBe(safetyIdentifier("t-1", "c-1"));
    expect(t.ai.safetyIdentifier).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps the caller's first audio for the session, and greets anyway (lines send frames from the start)", async () => {
    const t = await call([]);
    t.c.media("AAA=");
    t.c.media("BBB=");
    await t.c.start();
    await t.ai.idle();
    expect(t.ai.audioIn).toEqual(["AAA=", "BBB="]);
    expect(t.ai.of("response.create")).toHaveLength(1);
    t.c.media("CCC=");
    expect(t.ai.audioIn).toEqual(["AAA=", "BBB=", "CCC="]);
  });

  it("runs a tool the model asks for once, sends its result back and answers", async () => {
    const t = await call([{ say: "Hi!" }]);
    await t.c.start();
    await t.ai.idle();
    t.ai.then({ tool: "book_appointment", args: { service_ids: [S1], staff_id: "any", starts_at: "2026-12-15T15:00:00.000Z" } }, { say: "You're booked for Tuesday at 10." });
    await t.ai.caller("Book me a cut Tuesday at 10");
    expect(t.did).toEqual([["book", { serviceIds: [S1], staffId: "any", startsAt: "2026-12-15T15:00:00.000Z", name: undefined }]]);
    const out = t.ai.of("conversation.item.create") as Array<{ item: { type: string; call_id: string; output: string } }>;
    expect(out).toHaveLength(1);
    expect(out[0]!.item.type).toBe("function_call_output");
    expect(JSON.parse(out[0]!.item.output)).toMatchObject({ success: true, data: { ref: "AB12CD" } });
    expect(t.transcript).toEqual(["agent: Hi!", "caller: Book me a cut Tuesday at 10", "agent: You're booked for Tuesday at 10."]);
  });

  it("a made-up or failing tool call is answered as failed, and the call goes on", async () => {
    const t = await call([{ say: "Hi!" }], { caller: async () => Promise.reject(new Error("Database unavailable")) });
    await t.c.start();
    await t.ai.idle();
    t.ai.then({ tool: "find_client", args: {} }, { tool: "delete_everything", args: {} }, { say: "Sorry, how can I help?" });
    await t.ai.caller("Hello?");
    const outs = (t.ai.of("conversation.item.create") as Array<{ item: { output: string } }>).map((o) => JSON.parse(o.item.output));
    expect(outs[0]).toMatchObject({ success: false, message: "Database unavailable" });
    expect(outs[1]).toMatchObject({ success: false });
    expect(t.c.isEnded).toBe(false);
  });

  it("stops talking when the caller talks over it: clears the phone, cancels and trims what wasn't heard", async () => {
    const t = await call([{ say: "Hello, Salon here, we are open from nine to seven every day except Sunday", hold: true }]);
    await t.c.start();
    await t.ai.idle();
    // The greeting is still playing when the caller talks.
    await t.ai.interrupt();
    expect(t.clears()).toBe(1);
    expect(t.ai.of("response.cancel")).toHaveLength(1);
    const [trunc] = t.ai.of("conversation.item.truncate") as Array<{ item_id: string; content_index: number; audio_end_ms: number }>;
    expect(trunc).toMatchObject({ item_id: "item_1", content_index: 0 });
    // Never more than what was sent (one 20 ms frame).
    expect(trunc!.audio_end_ms).toBeLessThanOrEqual(20);
    // The cancelled response ended; the caller's words get an answer as usual.
    t.ai.then({ say: "Sure, what day?" });
    await t.ai.caller("I want to book");
    expect(t.transcript.at(-1)).toBe("agent: Sure, what day?");
    // Talking again over nothing playing only clears the phone.
    await t.ai.interrupt();
    expect(t.ai.of("response.cancel")).toHaveLength(1);
  });

  it("ends the call after a closing sentence when the model calls end_call, and tells the salon", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
    try {
      const t = await call([{ say: "Hi!" }]);
      await t.c.start();
      await t.ai.idle();
      t.ai.then({ tool: "end_call", args: { reason: "Booked, nothing else" } }, { say: "Thanks, see you Tuesday!" });
      await t.ai.caller("That's all, thanks");
      const closing = t.ai.of("response.create").at(-1) as { response: { instructions: string } };
      expect(closing.response.instructions).toContain("closing sentence");
      expect(t.did).toEqual([["end", "Booked, nothing else"]]);
      expect(t.hangups).toEqual([]);
      jest.advanceTimersByTime(6_000);
      await t.ai.idle();
      expect(t.hangups).toEqual(["agent_ended"]);
      expect(t.ends).toEqual(["agent_ended"]);
      expect(t.ai.closed).toBe(true);
      expect(t.transcript.at(-1)).toBe("agent: Thanks, see you Tuesday!");
    } finally {
      jest.useRealTimers();
    }
  });

  it("still ends the call when the salon's side of end_call fails (API down), as the agent approves it itself", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
    try {
      const t = await call([{ say: "Hi!" }], {
        end: async () => {
          throw new Error("API down");
        },
      });
      await t.c.start();
      await t.ai.idle();
      t.ai.then({ tool: "end_call", args: { reason: "Nothing else" } }, { say: "Bye!" });
      await t.ai.caller("That's all");
      const out = t.ai.of("conversation.item.create").map((e) => JSON.parse((e as { item: { output: string } }).item.output) as { success: boolean });
      expect(out.at(-1)).toEqual({ success: true, message: "Call completion approved." });
      jest.advanceTimersByTime(6_000);
      await t.ai.idle();
      expect(t.hangups).toEqual(["agent_ended"]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("closes the AI session it was opening when the call ended meanwhile", async () => {
    const ai = new FakeRealtime([{ say: "Hi!" }]);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const slow: typeof ai.connector = async (h, id) => {
      await gate;
      return ai.connector(h, id);
    };
    const s = salon();
    const p = phone();
    const c = new RealtimeCall({ tenantId: S1, callId: "c-slow", instructions: "x", greeting: "Greet.", language: "en", voice: "coral", tools: s.tools }, p.leg, slow);
    const starting = c.start();
    await c.stop("caller_hung_up");
    open();
    await starting;
    await ai.idle();
    expect(ai.closed).toBe(true);
    expect(ai.of("session.update")).toHaveLength(0);
    expect(ai.of("response.create")).toHaveLength(0);
  });

  it("waits for a busy response instead of failing, and ends the call on a real OpenAI error", async () => {
    const t = await call([{ say: "Hi!" }]);
    await t.c.start();
    await t.ai.idle();
    await t.ai.error("Conversation already has an active response in progress. Please wait until the response is finished.");
    expect(t.c.isEnded).toBe(false);
    await t.ai.error("Invalid session");
    expect(t.c.isEnded).toBe(true);
    expect(t.hangups).toEqual(["failed: Invalid session"]);
  });

  it("hangs up when OpenAI drops, and ignores audio after the end", async () => {
    const t = await call([{ say: "Hi!" }]);
    await t.c.start();
    await t.ai.idle();
    t.ai.drop("server closed");
    await t.ai.idle();
    expect(t.hangups).toEqual(["openai_closed: server closed"]);
    t.c.media("AAA=");
    expect(t.ai.audioIn).toEqual([]);
    await t.c.stop();
    expect(t.hangups).toHaveLength(1);
  });

  it("server_vad when asked, with the agent's defaults", () => {
    expect(turnDetection({ mode: "server_vad" })).toEqual({ type: "server_vad", threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 400, create_response: true, interrupt_response: true });
  });
});
