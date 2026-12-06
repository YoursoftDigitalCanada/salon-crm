import { genRequestId } from "../src/http";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("genRequestId", () => {
  it("keeps a safe incoming id", () => {
    expect(genRequestId({ headers: { "x-request-id": "abc-123_XYZ.789" } })).toBe("abc-123_XYZ.789");
  });
  it("mints a uuid when missing", () => {
    expect(genRequestId({ headers: {} })).toMatch(UUID);
  });
  it.each([
    ["too short", "abc"],
    ["too long", "a".repeat(65)],
    ["header injection", "abcdefgh\r\nSet-Cookie: x=1"],
    ["spaces", "abc defgh ijk"],
    ["unicode", "अनुरोध-आईडी-123"],
  ])("replaces an unsafe id (%s)", (_label, value) => {
    expect(genRequestId({ headers: { "x-request-id": value } })).toMatch(UUID);
  });
  it("ignores a repeated header (array)", () => {
    expect(genRequestId({ headers: { "x-request-id": ["aaaaaaaa", "bbbbbbbb"] } })).toMatch(UUID);
  });
});
