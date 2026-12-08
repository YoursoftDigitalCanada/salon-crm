// Meta's media download (PLAN.md review log #63): a voice note's id → its URL → its bytes, with the token both times.
import { ChannelError } from "@salon/channels";
import { type BytesFetch, waDownloadMedia } from "../src";

function fake(answers: Array<{ status: number; json?: unknown; bytes?: Uint8Array }>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const f: BytesFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const a = answers[calls.length - 1] ?? { status: 500 };
    return { ok: a.status < 400, status: a.status, text: async () => (a.json === undefined ? "" : JSON.stringify(a.json)), arrayBuffer: async () => (a.bytes ?? new Uint8Array()).slice().buffer };
  };
  return { f, calls };
}
const ogg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3]);

describe("waDownloadMedia", () => {
  it("asks Meta for the URL (only for this number), then downloads it with the token", async () => {
    const { f, calls } = fake([{ status: 200, json: { messaging_product: "whatsapp", url: "https://media.example/abc?x=1", mime_type: "audio/ogg; codecs=opus", sha256: "s", file_size: "7", id: "123" } }, { status: 200, bytes: ogg }]);
    const r = await waDownloadMedia(f, "EAAtoken", "123", { phoneNumberId: "555" });
    expect(r).toEqual({ bytes: ogg, mimeType: "audio/ogg; codecs=opus" });
    expect(calls).toEqual([
      { url: "https://graph.facebook.com/v25.0/123?phone_number_id=555", headers: { authorization: "Bearer EAAtoken" } },
      { url: "https://media.example/abc?x=1", headers: { authorization: "Bearer EAAtoken" } },
    ]);
  });

  it("refuses a file over 16 MB before downloading it", async () => {
    const { f, calls } = fake([{ status: 200, json: { url: "https://media.example/big", mime_type: "audio/ogg", file_size: String(17 * 1024 * 1024) } }]);
    await expect(waDownloadMedia(f, "t", "1")).rejects.toThrow("larger than 16 MB");
    expect(calls).toHaveLength(1);
  });

  it("Meta's error, or an expired URL (404), comes back as a ChannelError", async () => {
    const bad = fake([{ status: 400, json: { error: { message: "Invalid media id", code: 100 } } }]);
    await expect(waDownloadMedia(bad.f, "t", "1")).rejects.toThrow(new ChannelError("Invalid media id (WhatsApp)", false, "100"));
    const gone = fake([{ status: 200, json: { url: "https://media.example/old", mime_type: "audio/ogg", file_size: "3" } }, { status: 404 }]);
    await expect(waDownloadMedia(gone.f, "t", "1")).rejects.toBeInstanceOf(ChannelError);
  });
});
