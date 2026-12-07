import { PRESETS, defaultCurrency, defaultTax } from "../src/presets";
import { BUSINESS_TYPES, emailSchema, loginSchema, passwordSchema, registerSchema, slugSchema, timeZoneSchema, updateMeSchema } from "../src/validation";

describe("validation schemas", () => {
  it("normalises email: trims and lowercases", () => {
    expect(emailSchema.parse("  Meera@Example.COM ")).toBe("meera@example.com");
  });

  it.each(["", "a", "a@", "@b.com", "a b@c.com", `${"x".repeat(250)}@a.com`])("rejects email %j", (e) => {
    expect(emailSchema.safeParse(e).success).toBe(false);
  });

  it.each([
    ["1234567", false],
    ["12345678", true],
    ["        ", false],
    ["  abc  def  ", true],
    ["   abcd   ", false],
    ["पासवर्ड१२३४५", true],
    ["x".repeat(128), true],
    ["x".repeat(129), false],
  ])("password %j valid=%s", (p, ok) => {
    expect(passwordSchema.safeParse(p).success).toBe(ok);
  });

  it.each([
    ["glow-studio", true],
    ["GLOW-Studio", true],
    ["ab", false],
    ["-ab", false],
    ["ab-", false],
    ["a_b", false],
    ["x".repeat(48), true],
    ["x".repeat(49), false],
  ])("slug %j valid=%s", (s, ok) => {
    expect(slugSchema.safeParse(s).success).toBe(ok);
  });

  it.each([["Asia/Kolkata", true], ["America/Toronto", true], ["UTC", true], ["Mars/Base", false], ["", false]])("time zone %j valid=%s", (tz, ok) => {
    expect(timeZoneSchema.safeParse(tz).success).toBe(ok);
  });

  it("fills register defaults and reports every bad field", () => {
    const ok = registerSchema.parse({ name: "Meera", email: "m@x.com", password: "longenough", businessName: "Glow" });
    // Canada first (PLAN.md §0): no country unless picked (it is read from the time zone), Toronto time by default.
    expect(ok).toMatchObject({ businessType: "salon", timezone: "America/Toronto", locale: "en" });
    expect(ok.country).toBeUndefined();
    expect(registerSchema.parse({ name: "M", email: "m@x.com", password: "longenough", businessName: "G", country: "in" }).country).toBe("IN");
    const bad = registerSchema.safeParse({ name: "", email: "nope", password: "short", businessName: "", timezone: "Nowhere/City" });
    expect(bad.success).toBe(false);
    if (!bad.success) {
      expect(Object.keys(bad.error.flatten().fieldErrors).sort()).toEqual(["businessName", "email", "name", "password", "timezone"]);
    }
  });

  it("login does not apply the password policy (old passwords still log in)", () => {
    expect(loginSchema.safeParse({ email: "a@b.co", password: "x" }).success).toBe(true);
  });

  it("changing password requires the current one", () => {
    expect(updateMeSchema.safeParse({ newPassword: "newpassword1" }).success).toBe(false);
    expect(updateMeSchema.safeParse({ newPassword: "newpassword1", currentPassword: "old" }).success).toBe(true);
  });
});

describe("presets", () => {
  it("has a preset for every business type with valid services", () => {
    for (const t of BUSINESS_TYPES) {
      const p = PRESETS[t];
      expect(p.modules.length).toBeGreaterThan(0);
      for (const s of p.services) expect(s.durationMin).toBeGreaterThan(0);
    }
  });

  it("defaults tax and currency by country", () => {
    expect(defaultTax("IN")).toEqual({ name: "GST 18%", rate: "18", inclusive: true });
    expect(defaultTax("CA")).toBeNull();
    expect(defaultCurrency("CA")).toBe("CAD");
    expect(defaultCurrency("ZZ")).toBe("USD");
  });
});
