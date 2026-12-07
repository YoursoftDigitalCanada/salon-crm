import { customDomainSchema, isReservedSlug, normalizeDomain } from "../src/domains";

describe("normalizeDomain", () => {
  it.each([
    ["book.glowstudio.ca", "book.glowstudio.ca"],
    ["  https://Book.GlowStudio.CA/services?x=1 ", "book.glowstudio.ca"],
    ["glowstudio.ca.", "glowstudio.ca"],
    ["book.glowstudio.ca:443", "book.glowstudio.ca"],
    ["réservation.salon.ca", "xn--rservation-b7a.salon.ca"],
    ["a-b.co.uk", "a-b.co.uk"],
  ])("%s → %s", (input, out) => expect(normalizeDomain(input)).toBe(out));

  it.each(["", "localhost", "salon", "192.168.1.10", "[::1]", "my salon.com", "-bad.com", "bad-.com", "a..b.com", "under_score.com", "x.123", "glow.localhost", "printer.local", "a.internal", `${"a".repeat(64)}.com`, `${"a.".repeat(130)}com`])(
    "refuses %j",
    (input) => expect(normalizeDomain(input)).toBeNull(),
  );
});

describe("customDomainSchema", () => {
  it("gives the normalized domain or a field message", () => {
    expect(customDomainSchema.parse({ domain: "HTTPS://Book.Glow.ca/" })).toEqual({ domain: "book.glow.ca" });
    const r = customDomainSchema.safeParse({ domain: "not a domain" });
    expect(r.success).toBe(false);
    expect(r.error!.issues[0]!.message).toBe("Enter a domain like book.yoursalon.com");
  });
});

describe("isReservedSlug", () => {
  it("keeps our own host names for us", () => {
    for (const s of ["app", "API", "www", "book", "admin"]) expect(isReservedSlug(s)).toBe(true);
    expect(isReservedSlug("glow-studio")).toBe(false);
  });
});
