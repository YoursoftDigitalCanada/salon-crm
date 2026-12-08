import { AiUnavailableError, transcribe, type TranscribeFetch } from "../src";

function api(status: number, body: unknown) {
  const seen: Array<{ url: string; headers: Record<string, string>; form: FormData }> = [];
  const fetch: TranscribeFetch = async (url, init) => (seen.push({ url, headers: init.headers, form: init.body }), { ok: status < 400, status, json: async () => body });
  return { fetch, seen };
}
const base = { apiKey: "sk-test", model: "gpt-4o-transcribe-diarize", bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/ogg", fileName: "voice.ogg" };

describe("transcribe (OpenAI audio)", () => {
  it("sends the file with the agent's form fields and returns the words", async () => {
    const { fetch, seen } = api(200, { text: " kal shaam 5 baje haircut ", language: "hindi", duration: 3.4 });
    expect(await transcribe({ ...base, fetch })).toEqual({ text: "kal shaam 5 baje haircut", model: "gpt-4o-transcribe-diarize", language: "hindi", durationSeconds: 3 });
    expect(seen[0]!.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(seen[0]!.headers).toEqual({ authorization: "Bearer sk-test" });
    const f = seen[0]!.form;
    expect([f.get("model"), f.get("response_format"), f.get("chunking_strategy"), f.get("language")]).toEqual(["gpt-4o-transcribe-diarize", "diarized_json", "auto", null]);
    const file = f.get("file") as File;
    expect([file.name, file.type, file.size]).toEqual(["voice.ogg", "audio/ogg", 3]);
  });

  it("joins the segments when there is no text; empty or refused is AiUnavailableError", async () => {
    expect((await transcribe({ ...base, fetch: api(200, { segments: [{ text: "Hello" }, { text: " there " }] }).fetch })).text).toBe("Hello there");
    await expect(transcribe({ ...base, fetch: api(200, { text: "" }).fetch })).rejects.toThrow(new AiUnavailableError("AI transcription was empty."));
    await expect(transcribe({ ...base, fetch: api(500, {}).fetch })).rejects.toThrow("temporarily unavailable");
  });
});
