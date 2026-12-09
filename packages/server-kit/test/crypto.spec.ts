// Phase 18A: the shared AES-256-GCM helper keeps the API's format, so what the API sealed the voice service and the
// worker can open (and the other way round), and a wrong key or an edited value is refused.
import { createCipheriv, randomBytes } from "node:crypto";
import { decrypt, encrypt } from "../src/crypto";

const KEY = Buffer.alloc(32, 7).toString("base64");

describe("encrypt / decrypt", () => {
  it("round-trips, with a fresh iv each time", () => {
    const a = encrypt(KEY, '{"accountSid":"AC1","authToken":"t"}');
    const b = encrypt(KEY, '{"accountSid":"AC1","authToken":"t"}');
    expect(a).not.toBe(b);
    expect(decrypt(KEY, a)).toBe('{"accountSid":"AC1","authToken":"t"}');
  });

  it("reads the API's format: base64(iv[12] | tag[16] | ciphertext)", () => {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", Buffer.from(KEY, "base64"), iv);
    const body = Buffer.concat([c.update("hello", "utf8"), c.final()]);
    expect(decrypt(KEY, Buffer.concat([iv, c.getAuthTag(), body]).toString("base64"))).toBe("hello");
    const sealed = Buffer.from(encrypt(KEY, "hello"), "base64");
    expect(sealed.length).toBe(12 + 16 + 5);
  });

  it("refuses another key, an edited value and a value too short", () => {
    const sealed = encrypt(KEY, "secret");
    expect(() => decrypt(Buffer.alloc(32, 8).toString("base64"), sealed)).toThrow();
    const buf = Buffer.from(sealed, "base64");
    buf.writeUInt8(buf.readUInt8(buf.length - 1) ^ 1, buf.length - 1);
    expect(() => decrypt(KEY, buf.toString("base64"))).toThrow();
    expect(() => decrypt(KEY, Buffer.alloc(20).toString("base64"))).toThrow("ciphertext too short");
  });
});
