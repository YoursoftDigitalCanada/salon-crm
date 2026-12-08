// The connection to OpenAI Realtime (review log #74, step 2), against a local WebSocket server standing in for
// api.openai.com: the model in the URL, the key and safety identifier as headers, events as JSON both ways, a socket
// that never opens times out, and closing is reported.
import { type AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { openAiRealtime } from "../src/realtime/connector";

let wss: WebSocketServer;
let url: string;
const seen: { url?: string; auth?: string; safety?: string; messages: unknown[] } = { messages: [] };
let peer: WebSocket | undefined;

beforeAll(async () => {
  wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/v1/realtime`;
  wss.on("connection", (ws, req) => {
    peer = ws;
    seen.url = req.url;
    seen.auth = req.headers.authorization;
    seen.safety = req.headers["openai-safety-identifier"] as string;
    ws.on("message", (d) => seen.messages.push(JSON.parse(d.toString())));
  });
});
afterAll(async () => {
  await new Promise<void>((r) => wss.close(() => r()));
});

it("connects with the model, key and safety identifier, and speaks JSON both ways", async () => {
  const events: unknown[] = [];
  const closed: string[] = [];
  const socket = await openAiRealtime({ apiKey: "test-key-not-real", model: "gpt-realtime-2", url })({ onEvent: (e) => void events.push(e), onClose: (r) => void closed.push(r) }, "abc123");
  expect(seen).toMatchObject({ url: "/v1/realtime?model=gpt-realtime-2", auth: "Bearer test-key-not-real", safety: "abc123" });
  socket.send({ type: "session.update", session: { type: "realtime" } });
  expect(socket.sendAudio("AAA=")).toBe(true);
  peer!.send(JSON.stringify({ type: "session.created", session: { id: "s1" } }));
  peer!.send("not json");
  await new Promise((r) => setTimeout(r, 50));
  expect(seen.messages).toEqual([{ type: "session.update", session: { type: "realtime" } }, { type: "input_audio_buffer.append", audio: "AAA=" }]);
  expect(events).toEqual([{ type: "session.created", session: { id: "s1" } }]);
  socket.close();
  await new Promise((r) => setTimeout(r, 50));
  expect(closed).toHaveLength(1);
  expect(() => socket.send({ type: "x" })).toThrow("not connected");
  expect(socket.sendAudio("AAA=")).toBe(false);
});

it("drops caller audio instead of queueing it when the socket is backed up", async () => {
  const socket = await openAiRealtime({ apiKey: "test-key-not-real", model: "m", url, maxBufferedAudioPackets: 0 })({ onEvent: () => undefined, onClose: () => undefined }, "x");
  expect(socket.sendAudio("AAA=")).toBe(false);
  socket.close();
});

it("fails when the server can't be reached", async () => {
  await expect(openAiRealtime({ apiKey: "k", model: "m", url: "ws://127.0.0.1:1/v1/realtime" })({ onEvent: () => undefined, onClose: () => undefined }, "x")).rejects.toThrow("OpenAI Realtime connection failed.");
});
