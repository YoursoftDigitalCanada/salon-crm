// The browser test call's signed ticket (src/browser-test-token.ts): only the shared secret makes one, it can't be
// edited, and it stops working when it expires.
import { browserTestUrl, readBrowserTestTicket, signBrowserTestTicket } from "../src/browser-test-token";

const SECRET = "voice-internal-token-for-tests-0123456789";
const T = { tenantId: "11111111-1111-4111-8111-111111111111", callId: "22222222-2222-4222-8222-222222222222", expiresAt: 2_000_000 };

describe("browser test tickets", () => {
  it("round-trips, safe in a URL path", () => {
    const token = signBrowserTestTicket(SECRET, T);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(readBrowserTestTicket(SECRET, token, 1_999_999)).toEqual(T);
  });

  it("is refused when expired, signed with another secret, edited, or not a ticket", () => {
    const token = signBrowserTestTicket(SECRET, T);
    expect(readBrowserTestTicket(SECRET, token, 2_000_000)).toBeNull();
    expect(readBrowserTestTicket("another-secret-0123456789abcdef0123", token, 0)).toBeNull();
    expect(readBrowserTestTicket("", token, 0)).toBeNull();
    const [body, sig] = token.split(".") as [string, string];
    const other = Buffer.from(JSON.stringify({ t: "33333333-3333-4333-8333-333333333333", c: T.callId, e: T.expiresAt })).toString("base64url");
    expect(readBrowserTestTicket(SECRET, `${other}.${sig}`, 0)).toBeNull();
    expect(readBrowserTestTicket(SECRET, `${body}.${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`, 0)).toBeNull();
    expect(readBrowserTestTicket(SECRET, "../../etc/passwd", 0)).toBeNull();
    expect(() => signBrowserTestTicket("", T)).toThrow();
  });

  it("is opened on the voice service's public address, over TLS when that is https", () => {
    expect(browserTestUrl("https://voice.example.com/", "a.b")).toBe("wss://voice.example.com/ws/browser-test/a.b");
    expect(browserTestUrl("http://localhost:4100", "a.b")).toBe("ws://localhost:4100/ws/browser-test/a.b");
  });
});
