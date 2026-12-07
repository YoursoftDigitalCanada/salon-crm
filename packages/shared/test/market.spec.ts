import {
  countryForZone,
  DEFAULT_COUNTRY,
  DEFAULT_TIME_ZONE,
  defaultCurrency,
  defaultTax,
  registerSchema,
} from "../src";

describe("launch market defaults (Canada first, India second)", () => {
  it("a new salon is in Canada unless its time zone is India's", () => {
    expect([DEFAULT_COUNTRY, DEFAULT_TIME_ZONE]).toEqual(["CA", "America/Toronto"]);
    for (const tz of [
      "America/Toronto",
      "America/Vancouver",
      "America/Halifax",
      "America/St_Johns",
      "Europe/London",
      "",
      null,
      undefined,
    ])
      expect([tz, countryForZone(tz)]).toEqual([tz, "CA"]);
    for (const tz of ["Asia/Kolkata", "Asia/Calcutta"])
      expect([tz, countryForZone(tz)]).toEqual([tz, "IN"]);
  });

  it("currency follows the country; Canada's first tax rate waits for the province (Phase 8), India's is GST 18%", () => {
    expect(defaultCurrency(countryForZone(DEFAULT_TIME_ZONE))).toBe("CAD");
    expect(defaultCurrency(countryForZone("Asia/Kolkata"))).toBe("INR");
    expect(defaultTax("CA")).toBeNull();
    expect(defaultTax("IN")).toEqual({ name: "GST 18%", rate: "18", inclusive: true });
  });

  it("the sign-up form's time zone decides; an explicit country wins", () => {
    const base = { name: "M", email: "m@x.com", password: "longenough", businessName: "G" };
    expect(registerSchema.parse(base).timezone).toBe("America/Toronto");
    expect(registerSchema.parse({ ...base, timezone: "America/Vancouver" }).timezone).toBe(
      "America/Vancouver",
    );
    expect(registerSchema.parse({ ...base, country: "ca", timezone: "Asia/Kolkata" }).country).toBe(
      "CA",
    );
  });
});
