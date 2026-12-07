import { ONBOARDING_DONE, ONBOARDING_STEPS, dayHoursSchema, onboardingBusinessSchema, onboardingHoursSchema, onboardingPatchSchema, onboardingServicesSchema, priceSchema } from "../src";

const week = (over: Partial<Record<number, object>> = {}) =>
  Array.from({ length: 7 }, (_, weekday) => ({ weekday, isClosed: weekday === 0, openTime: "10:00", closeTime: "20:00", ...(over[weekday] ?? {}) }));

describe("onboarding steps", () => {
  it("has five steps and 'done' means all five finished", () => {
    expect(ONBOARDING_STEPS).toEqual(["business", "hours", "services", "team", "branding"]);
    expect(ONBOARDING_DONE).toBe(5);
  });
});

describe("business step", () => {
  const ok = { name: "  Glow  ", businessType: "salon", country: "in", currency: "inr", timezone: "Asia/Kolkata", locale: "hi" };
  it("trims and normalises; empty optional text becomes null", () => {
    expect(onboardingBusinessSchema.parse({ ...ok, phone: "", address: " ", city: "" })).toMatchObject({ name: "Glow", country: "IN", currency: "INR", phone: null, address: null, city: null });
  });
  it.each([
    [{ name: "" }, "name"],
    [{ name: "x".repeat(121) }, "name"],
    [{ businessType: "cafe" }, "businessType"],
    [{ phone: "98765" }, "phone"],
    [{ timezone: "Mars/Base" }, "timezone"],
    [{ locale: "de" }, "locale"],
    [{ currency: "RUPEE" }, "currency"],
  ])("rejects %j", (bad, field) => {
    const r = onboardingBusinessSchema.safeParse({ ...ok, ...bad });
    expect(r.success).toBe(false);
    expect(r.error!.issues[0]!.path[0]).toBe(field);
  });
  it("accepts every UI language", () => {
    for (const locale of ["en", "hi", "es", "pt", "it"]) expect(onboardingBusinessSchema.safeParse({ ...ok, locale }).success).toBe(true);
  });
});

describe("hours step", () => {
  it("accepts a normal week, a closed day needs no times", () => {
    expect(onboardingHoursSchema.safeParse({ days: week() }).success).toBe(true);
    expect(dayHoursSchema.safeParse({ weekday: 3, isClosed: true, openTime: null, closeTime: null }).success).toBe(true);
  });
  it.each([
    [{ openTime: "20:00", closeTime: "10:00" }, "closeTime"],
    [{ openTime: "10:00", closeTime: "10:00" }, "closeTime"],
    [{ openTime: "24:00" }, "openTime"],
    [{ openTime: "9:00" }, "openTime"],
    [{ openTime: null }, "openTime"],
    [{ breakStart: "13:00" }, "breakEnd"],
    [{ breakStart: "14:00", breakEnd: "13:00" }, "breakEnd"],
    [{ breakStart: "09:00", breakEnd: "11:00" }, "breakStart"],
    [{ breakStart: "19:30", breakEnd: "20:00" }, "breakStart"],
  ])("rejects an open day with %j", (bad, field) => {
    const r = dayHoursSchema.safeParse({ weekday: 1, isClosed: false, openTime: "10:00", closeTime: "20:00", ...bad });
    expect(r.success).toBe(false);
    expect(r.error!.issues[0]!.path[0]).toBe(field);
  });
  it("accepts a break inside hours and the last minute of the day", () => {
    expect(dayHoursSchema.safeParse({ weekday: 1, isClosed: false, openTime: "00:00", closeTime: "23:59", breakStart: "13:00", breakEnd: "14:00" }).success).toBe(true);
  });
  it("needs exactly 7 distinct weekdays", () => {
    expect(onboardingHoursSchema.safeParse({ days: week().slice(0, 6) }).success).toBe(false);
    const dup = week();
    dup[6] = { ...dup[5]! };
    expect(onboardingHoursSchema.safeParse({ days: dup }).success).toBe(false);
  });
});

describe("services step", () => {
  it.each([["0", "0"], ["499", "499"], [499.5, "499.5"], ["  1200.00 ", "1200.00"], ["10000000", "10000000"]])("price %j → %j", (input, out) => {
    expect(priceSchema.parse(input)).toBe(out);
  });
  it.each([["-1"], ["1.234"], ["abc"], [""], ["1e5"], ["10000000.01"], [Number.NaN]])("rejects price %j", (bad) => {
    expect(priceSchema.safeParse(bad).success).toBe(false);
  });
  it("rejects duplicate names (case-insensitive), bad durations, and allows an empty list", () => {
    const s = (name: string, durationMin = 30) => ({ name, durationMin, price: "100" });
    expect(onboardingServicesSchema.safeParse({ services: [s("Cut"), s("cut")] }).success).toBe(false);
    expect(onboardingServicesSchema.safeParse({ services: [s("Cut", 4)] }).success).toBe(false);
    expect(onboardingServicesSchema.safeParse({ services: [s("Cut", 721)] }).success).toBe(false);
    expect(onboardingServicesSchema.safeParse({ services: [s("Cut", 30.5)] }).success).toBe(false);
    expect(onboardingServicesSchema.safeParse({ services: [] }).success).toBe(true);
    expect(onboardingServicesSchema.safeParse({ services: [s("बाल कटवाना ✂️")] }).success).toBe(true);
  });
});

describe("patch body", () => {
  it("routes data by step and rejects unknown steps or mismatched data", () => {
    expect(onboardingPatchSchema.safeParse({ step: "team", data: {} }).success).toBe(true);
    expect(onboardingPatchSchema.safeParse({ step: "team" }).success).toBe(true);
    expect(onboardingPatchSchema.safeParse({ step: "branding", data: { brandColor: "#7C5CFF" } }).success).toBe(true);
    expect(onboardingPatchSchema.safeParse({ step: "branding", data: { brandColor: "purple" } }).success).toBe(false);
    expect(onboardingPatchSchema.safeParse({ step: "payments", data: {} }).success).toBe(false);
    expect(onboardingPatchSchema.safeParse({ step: "hours", data: { services: [] } }).success).toBe(false);
  });
});
