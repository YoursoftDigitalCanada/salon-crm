// The Resumable Upload API (PLAN.md review log #58): the receipt template's example PDF becomes a header handle.
import { type MediaFetch, waTemplateComponents, waUploadHandle } from "../src";

function fake(answers: Array<[number, unknown]>) {
  const calls: Array<{ url: string; init: Parameters<MediaFetch>[1] }> = [];
  const f: MediaFetch = async (url, init) => {
    calls.push({ url, init });
    const [status, body] = answers[Math.min(calls.length - 1, answers.length - 1)] ?? [500, {}];
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  return { f, calls };
}
const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0xff, 0x00, 0x0a]); // "%PDF-" and bytes past ASCII

describe("WhatsApp media upload", () => {
  it("starts a session on the app, then sends the bytes with the token in the header", async () => {
    const { f, calls } = fake([
      [200, { id: "upload:MTphdHRhY2htZW50Ojc" }],
      [200, { h: "4::aW1hZ2UvcGRm" }],
    ]);
    expect(await waUploadHandle(f, "100000000000001", "EAAtoken", { name: "receipt-sample.pdf", type: "application/pdf", bytes: pdf })).toBe("4::aW1hZ2UvcGRm");
    expect(calls).toHaveLength(2);
    const u = new URL(calls[0]!.url);
    expect(`${u.origin}${u.pathname}`).toBe("https://graph.facebook.com/v25.0/100000000000001/uploads");
    expect(Object.fromEntries(u.searchParams)).toEqual({ file_name: "receipt-sample.pdf", file_length: "8", file_type: "application/pdf", access_token: "EAAtoken" });
    expect(calls[0]!.init?.method).toBe("POST");
    expect(calls[1]!.url).toBe("https://graph.facebook.com/v25.0/upload:MTphdHRhY2htZW50Ojc");
    expect(calls[1]!.init?.headers).toEqual({ authorization: "OAuth EAAtoken", file_offset: "0" });
    expect(calls[1]!.init?.body).toBe(pdf); // the bytes as they are, not text
  });

  it("refuses as Meta answers: an error, or no session or handle", async () => {
    await expect(waUploadHandle(fake([[400, { error: { message: "Invalid OAuth access token", code: 190 } }]]).f, "1", "t", { name: "a.pdf", type: "application/pdf", bytes: pdf })).rejects.toMatchObject({
      retryable: false,
      code: "190",
    });
    await expect(waUploadHandle(fake([[200, { id: "nope" }]]).f, "1", "t", { name: "a.pdf", type: "application/pdf", bytes: pdf })).rejects.toThrow();
    await expect(waUploadHandle(fake([[200, { id: "upload:1" }], [503, {}]]).f, "1", "t", { name: "a.pdf", type: "application/pdf", bytes: pdf })).rejects.toMatchObject({ retryable: true });
  });

  it("puts the PDF header first, with its example handle", () => {
    expect(waTemplateComponents("Receipt {{1}}.", ["INV-1"], [], "4::h")).toEqual([
      { type: "HEADER", format: "DOCUMENT", example: { header_handle: ["4::h"] } },
      { type: "BODY", text: "Receipt {{1}}.", example: { body_text: [["INV-1"]] } },
    ]);
  });
});
