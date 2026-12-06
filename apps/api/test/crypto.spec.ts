import { decrypt, encrypt, hashPassword, randomToken, safeEqual, tokenHash, verifyPassword } from "../src/common/crypto";
import { base32Decode, base32Encode, hotp, otpauthUrl, totp, verifyTotp } from "../src/common/totp";

describe("TOTP (RFC 6238 / RFC 4226 vectors)", () => {
  const key = Buffer.from("12345678901234567890");
  const secret = base32Encode(key);

  it("base32 round-trips and matches the RFC 4648 example", () => {
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Decode("MZXW6YTBOI").toString()).toBe("foobar");
    expect(base32Decode("mzxw 6ytb oi======").toString()).toBe("foobar");
    expect(() => base32Decode("1189")).toThrow();
  });

  it.each([
    [0, "755224"],
    [1, "287082"],
    [9, "520489"],
  ])("HOTP counter %i = %s (RFC 4226 appendix D)", (c, code) => {
    expect(hotp(key, c)).toBe(code);
  });

  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ])("TOTP at t=%i is %s (RFC 6238 SHA-1 vectors, 6 digits)", (t, code) => {
    expect(totp(secret, t * 1000)).toBe(code);
  });

  it("accepts ±1 step of clock drift, not more, and returns the matched step", () => {
    const now = 1_700_000_000_000;
    const code = totp(secret, now);
    expect(verifyTotp(secret, code, now)).toBe(Math.floor(now / 30_000));
    expect(verifyTotp(secret, code, now + 30_000)).not.toBeNull();
    expect(verifyTotp(secret, code, now - 30_000)).not.toBeNull();
    expect(verifyTotp(secret, code, now + 61_000)).toBeNull();
  });

  it.each([["12345"], ["1234567"], ["abcdef"], [""], ["12 345"]])("rejects malformed code %j", (c) => {
    expect(verifyTotp(secret, c)).toBeNull();
  });

  it("builds an otpauth URL authenticator apps understand", () => {
    const u = new URL(otpauthUrl("Salon CRM", "a@b.co", "ABC"));
    expect(u.protocol).toBe("otpauth:");
    expect(u.searchParams.get("secret")).toBe("ABC");
    expect(u.searchParams.get("issuer")).toBe("Salon CRM");
    expect(decodeURIComponent(u.pathname)).toContain("Salon CRM:a@b.co");
  });
});

describe("crypto helpers", () => {
  const key = Buffer.alloc(32, 9).toString("base64");

  it("AES-GCM round-trips unicode and detects tampering or a wrong key", () => {
    const sealed = encrypt(key, "सीक्रेट secret 🔐");
    expect(decrypt(key, sealed)).toBe("सीक्रेट secret 🔐");
    expect(encrypt(key, "x")).not.toBe(encrypt(key, "x"));
    const buf = Buffer.from(sealed, "base64");
    buf[buf.length - 1]! ^= 1;
    expect(() => decrypt(key, buf.toString("base64"))).toThrow();
    expect(() => decrypt(Buffer.alloc(32, 1).toString("base64"), sealed)).toThrow();
    expect(() => decrypt(key, "c2hvcnQ=")).toThrow();
  });

  it("argon2id hashes verify, are salted, and reject wrong or missing hashes", async () => {
    const h1 = await hashPassword("pässwörd 123");
    const h2 = await hashPassword("pässwörd 123");
    expect(h1).toMatch(/^\$argon2id\$/);
    expect(h1).not.toBe(h2);
    expect(await verifyPassword(h1, "pässwörd 123")).toBe(true);
    expect(await verifyPassword(h1, "pässwörd 124")).toBe(false);
    expect(await verifyPassword(null, "anything")).toBe(false);
    expect(await verifyPassword("not-a-hash", "x")).toBe(false);
  });

  it("token hashes depend on the pepper; random tokens are long and unique", () => {
    expect(tokenHash("p1", "t")).not.toBe(tokenHash("p2", "t"));
    expect(tokenHash("p1", "t")).toMatch(/^[0-9a-f]{64}$/);
    const a = randomToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Set(Array.from({ length: 200 }, () => randomToken())).size).toBe(200);
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });
});
