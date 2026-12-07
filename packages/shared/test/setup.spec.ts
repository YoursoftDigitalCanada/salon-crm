import { bookingSettingsSchema, businessUpdateSchema, staffCreateSchema, staffServicesSchema, staffShiftsSchema, staffUpdateSchema, timeOffCreateSchema, timeOffUpdateSchema, branchCreateSchema, closureCreateSchema, closureUpdateSchema, dateSchema, taxPercentSchema, taxPresetSchema, taxRateCreateSchema, taxRateUpdateSchema } from "../src";

const booking = (over: Record<string, unknown> = {}) => ({
  slotIntervalMin: 15,
  minNoticeMin: 60,
  maxAdvanceDays: 60,
  allowAnyStaff: true,
  autoConfirm: true,
  cancelWindowH: 4,
  rescheduleWindowH: 4,
  depositMode: "none",
  depositValue: "0",
  requireOtp: false,
  waitlistEnabled: true,
  termsText: null,
  ...over,
});
const fieldsOf = (r: { success: boolean; error?: { issues: { path: (string | number)[] }[] } }) => (r.success ? [] : r.error!.issues.map((i) => i.path.join(".")).sort());

describe("dateSchema", () => {
  it.each(["2028-02-29", "2027-12-31", "2000-02-29"])("accepts %s", (d) => expect(dateSchema.safeParse(d).success).toBe(true));
  it.each(["2027-02-29", "1900-02-29", "2027-13-01", "2027-04-31", "27-01-01", "2027-1-1", ""])("refuses %s", (d) => expect(dateSchema.safeParse(d).success).toBe(false));
});

describe("closures", () => {
  it("a single day, and at most 366 days counting both ends", () => {
    expect(closureCreateSchema.safeParse({ startsOn: "2027-01-01", endsOn: "2027-01-01" }).success).toBe(true);
    expect(closureCreateSchema.safeParse({ startsOn: "2028-01-01", endsOn: "2028-12-31" }).success).toBe(true);
    expect(fieldsOf(closureCreateSchema.safeParse({ startsOn: "2027-01-01", endsOn: "2028-01-02" }))).toEqual(["endsOn"]);
    expect(fieldsOf(closureCreateSchema.safeParse({ startsOn: "2027-01-02", endsOn: "2027-01-01" }))).toEqual(["endsOn"]);
  });
  it("blank reason becomes null; branchId must be a uuid or null", () => {
    expect(closureCreateSchema.parse({ startsOn: "2027-01-01", endsOn: "2027-01-01", reason: "  " }).reason).toBeNull();
    expect(fieldsOf(closureCreateSchema.safeParse({ startsOn: "2027-01-01", endsOn: "2027-01-01", branchId: "x" }))).toEqual(["branchId"]);
  });
  it("an update needs at least one field; a lone end is checked later against the stored one", () => {
    expect(closureUpdateSchema.safeParse({}).success).toBe(false);
    expect(closureUpdateSchema.safeParse({ endsOn: "2027-01-01" }).success).toBe(true);
  });
});

describe("branches", () => {
  it("normalises blanks and checks coordinates", () => {
    const b = branchCreateSchema.parse({ name: "  Main  ", timezone: "Europe/Rome", phone: "", address: "" });
    expect(b).toMatchObject({ name: "Main", phone: null, address: null });
    expect(fieldsOf(branchCreateSchema.safeParse({ name: "X", timezone: "Europe/Rome", lat: -91, lng: 181 }))).toEqual(["lat", "lng"]);
  });
});

describe("booking settings", () => {
  it("accepts the defaults", () => expect(bookingSettingsSchema.safeParse(booking()).success).toBe(true));
  it.each([7, 0, 90])("slot interval %s is not offered", (v) => expect(fieldsOf(bookingSettingsSchema.safeParse(booking({ slotIntervalMin: v })))).toEqual(["slotIntervalMin"]));
  it("percent deposits are 0–100 and above zero; fixed deposits need an amount", () => {
    expect(bookingSettingsSchema.safeParse(booking({ depositMode: "percent", depositValue: "100" })).success).toBe(true);
    expect(fieldsOf(bookingSettingsSchema.safeParse(booking({ depositMode: "percent", depositValue: "100.01" })))).toEqual(["depositValue"]);
    expect(fieldsOf(bookingSettingsSchema.safeParse(booking({ depositMode: "percent", depositValue: "0" })))).toEqual(["depositValue"]);
    expect(fieldsOf(bookingSettingsSchema.safeParse(booking({ depositMode: "fixed", depositValue: 0 })))).toEqual(["depositValue"]);
    expect(bookingSettingsSchema.safeParse(booking({ depositMode: "fixed", depositValue: 499.99 })).success).toBe(true);
  });
  it("windows and notice have limits", () => {
    expect(fieldsOf(bookingSettingsSchema.safeParse(booking({ minNoticeMin: 10081, maxAdvanceDays: 731, cancelWindowH: 721, rescheduleWindowH: -1 })))).toEqual([
      "cancelWindowH",
      "maxAdvanceDays",
      "minNoticeMin",
      "rescheduleWindowH",
    ]);
  });
});

describe("tax rates", () => {
  it.each(["0", "5", "8.875", "18", "100", "12.3456", 18])("accepts %s %%", (v) => expect(taxPercentSchema.safeParse(v).success).toBe(true));
  it.each(["100.0001", "-1", "12.34567", "1e2", "abc", ""])("refuses %s", (v) => expect(taxPercentSchema.safeParse(v).success).toBe(false));
  it("defaults: inclusive, not a default rate, no parts", () =>
    expect(taxRateCreateSchema.parse({ name: "GST", rate: "18" })).toEqual({ name: "GST", rate: "18", components: [], isInclusive: true, isDefault: false, isProductDefault: false }));
  it("parts: the rate is their exact sum; given, it must match; codes are upper-cased and can't repeat", () => {
    const parts = [
      { code: "gst", name: "GST", rate: "5" },
      { code: "QST", name: "QST", rate: "9.975" },
    ];
    expect(taxRateCreateSchema.parse({ name: "GST + QST", components: parts })).toMatchObject({ rate: "14.975", components: [{ code: "GST" }, { code: "QST" }] });
    expect(taxRateCreateSchema.safeParse({ name: "x", rate: "14.975", components: parts }).success).toBe(true);
    expect(taxRateCreateSchema.safeParse({ name: "x", rate: "15", components: parts }).error?.issues.map((i) => [i.path.join("."), i.message])).toEqual([["rate", "The parts add up to 14.975 %"]]);
    expect(taxRateCreateSchema.safeParse({ name: "x", components: [parts[0], { ...parts[0], code: "GST" }] }).error?.issues.map((i) => i.path.join("."))).toEqual(["components.1.code"]);
    // 33.3333 × 3 = 99.9999: exact, no float drift.
    expect(taxRateCreateSchema.parse({ name: "x", components: ["A", "B", "C"].map((code) => ({ code, name: code, rate: "33.3333" })) }).rate).toBe("99.9999");
    expect(taxRateUpdateSchema.parse({ components: parts })).toMatchObject({ rate: "14.975" });
    expect(taxRateUpdateSchema.parse({ components: [], rate: "5" })).toEqual({ components: [], rate: "5" });
  });
  it("province presets take a 2-letter code; provincial tax on services is off unless asked", () => {
    expect(taxPresetSchema.parse({ province: " bc " })).toEqual({ province: "BC", provincialOnServices: false });
    expect(taxPresetSchema.safeParse({ province: "British Columbia" }).success).toBe(false);
  });
});

describe("services", () => {
  const base = { name: "Cut", durationMin: 30, price: "300" };
  it("accepts a minimal service and normalises blanks", async () => {
    const { serviceCreateSchema } = await import("../src");
    expect(serviceCreateSchema.parse({ ...base, description: " ", sacCode: "" })).toMatchObject({ description: null, sacCode: null });
  });
  it("free services must cost 0; SAC codes are 6 digits; resources listed once", async () => {
    const { serviceCreateSchema, serviceUpdateSchema } = await import("../src");
    expect(fieldsOf(serviceCreateSchema.safeParse({ ...base, priceType: "free" }))).toEqual(["price"]);
    expect(serviceCreateSchema.safeParse({ ...base, priceType: "free", price: 0 }).success).toBe(true);
    expect(fieldsOf(serviceCreateSchema.safeParse({ ...base, sacCode: "99972" }))).toEqual(["sacCode"]);
    const id = "11111111-1111-4111-8111-111111111111";
    expect(fieldsOf(serviceCreateSchema.safeParse({ ...base, resourceIds: [id, id] }))).toEqual(["resourceIds"]);
    expect(serviceUpdateSchema.safeParse({}).success).toBe(false);
    // Changing only the type to free is fine here; the API zeroes the stored price.
    expect(serviceUpdateSchema.safeParse({ priceType: "free" }).success).toBe(true);
  });
  it("deposit overrides follow the booking-policy rules", async () => {
    const { depositOverrideSchema } = await import("../src");
    expect(depositOverrideSchema.safeParse({ mode: "percent", value: "101" }).success).toBe(false);
    expect(depositOverrideSchema.safeParse({ mode: "fixed", value: "0" }).success).toBe(false);
    expect(depositOverrideSchema.safeParse({ mode: "none", value: "0" }).success).toBe(true);
  });
});

describe("reorder", () => {
  it("needs at least one id, each once", async () => {
    const { reorderSchema } = await import("../src");
    const id = "11111111-1111-4111-8111-111111111111";
    expect(reorderSchema.safeParse({ ids: [] }).success).toBe(false);
    expect(reorderSchema.safeParse({ ids: [id, id] }).success).toBe(false);
    expect(reorderSchema.safeParse({ ids: [id] }).success).toBe(true);
  });
});

describe("staff", () => {
  it("trims the name, lowercases the email, blank email is none", () => {
    const r = staffCreateSchema.parse({ name: " Priya ", email: "A@B.Test", color: "#AABBCC" });
    expect(r).toMatchObject({ name: "Priya", email: "a@b.test", color: "#AABBCC" });
    expect(staffCreateSchema.parse({ name: "P", email: "" }).email).toBeNull();
    expect(fieldsOf(staffCreateSchema.safeParse({ name: "", color: "purple", commissionServicePct: "100.01" }))).toEqual(["color", "commissionServicePct", "name"]);
    expect(staffUpdateSchema.safeParse({}).success).toBe(false);
    expect(staffUpdateSchema.safeParse({ memberId: null }).success).toBe(true);
  });
});

describe("shifts", () => {
  const s = (weekday: number, startTime: string, endTime: string, more: Record<string, unknown> = {}) => ({ weekday, startTime, endTime, ...more });
  const check = (shifts: unknown[]) => fieldsOf(staffShiftsSchema.safeParse({ shifts }));
  it("allows split shifts and touching ends, refuses overlaps", () => {
    expect(check([s(1, "09:00", "13:00"), s(1, "13:00", "17:00"), s(2, "09:00", "13:00")])).toEqual([]);
    expect(check([s(1, "09:00", "13:00"), s(1, "12:59", "17:00")])).toEqual(["shifts.1.startTime"]);
  });
  it("same hours in separate date ranges don't clash; open-ended ranges do", () => {
    expect(check([s(6, "10:00", "16:00", { validTo: "2027-03-31" }), s(6, "10:00", "16:00", { validFrom: "2027-04-01" })])).toEqual([]);
    expect(check([s(6, "10:00", "16:00", { validTo: "2027-04-01" }), s(6, "10:00", "16:00", { validFrom: "2027-04-01" })])).toEqual(["shifts.1.startTime"]);
    expect(check([s(6, "10:00", "16:00"), s(6, "11:00", "12:00", { validFrom: "2030-01-01" })])).toEqual(["shifts.1.startTime"]);
  });
  it("times, breaks, weekdays and ranges", () => {
    expect(check([s(0, "24:00", "25:00")])).toEqual(["shifts.0.endTime", "shifts.0.startTime"]);
    expect(check([s(0, "10:00", "10:00")])).toEqual(["shifts.0.endTime"]);
    expect(check([s(7, "10:00", "11:00")])).toEqual(["shifts.0.weekday"]);
    expect(check([s(0, "10:00", "18:00", { breakStart: "13:00" })])).toEqual(["shifts.0.breakEnd"]);
    expect(check([s(0, "10:00", "18:00", { breakStart: "10:00", breakEnd: "10:30" })])).toEqual(["shifts.0.breakStart"]);
    expect(check([s(0, "10:00", "18:00", { breakStart: "13:00", breakEnd: "13:30" })])).toEqual([]);
    expect(check([s(0, "10:00", "18:00", { validFrom: "2027-02-01", validTo: "2027-01-31" })])).toEqual(["shifts.0.validTo"]);
    expect(check(Array.from({ length: 71 }, (_, i) => s(i % 7, "00:00", "00:01", { validFrom: `2027-01-${String((i % 28) + 1).padStart(2, "0")}`, validTo: `2027-01-${String((i % 28) + 1).padStart(2, "0")}` })))).toContain("shifts");
  });
});

describe("time off", () => {
  it("needs an offset, a positive span and at most 366 days", () => {
    expect(timeOffCreateSchema.safeParse({ startsAt: "2027-01-01T00:00:00Z", endsAt: "2027-01-01T00:00:01Z" }).success).toBe(true);
    expect(fieldsOf(timeOffCreateSchema.safeParse({ startsAt: "2027-01-01T00:00:00", endsAt: "2027-01-02T00:00:00Z" }))).toEqual(["startsAt"]);
    expect(fieldsOf(timeOffCreateSchema.safeParse({ startsAt: "2027-01-01T10:00:00+05:30", endsAt: "2027-01-01T04:30:00Z" }))).toEqual(["endsAt"]);
    expect(timeOffCreateSchema.safeParse({ startsAt: "2027-01-01T00:00:00Z", endsAt: "2028-01-02T00:00:00Z" }).success).toBe(true);
    expect(fieldsOf(timeOffCreateSchema.safeParse({ startsAt: "2027-01-01T00:00:00Z", endsAt: "2028-01-02T00:00:01Z" }))).toEqual(["endsAt"]);
  });
  it("an update with one end is checked later against the stored other end", () => {
    expect(timeOffUpdateSchema.safeParse({ endsAt: "2027-01-01T00:00:00Z" }).success).toBe(true);
    expect(timeOffUpdateSchema.safeParse({}).success).toBe(false);
  });
});

describe("staff services", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  it("each service once, overrides bounded", () => {
    expect(staffServicesSchema.safeParse({ services: [] }).success).toBe(true);
    expect(staffServicesSchema.safeParse({ services: [{ serviceId: id, priceOverride: "499", durationOverride: 45 }] }).success).toBe(true);
    expect(fieldsOf(staffServicesSchema.safeParse({ services: [{ serviceId: id }, { serviceId: id }] }))).toEqual(["services"]);
    expect(fieldsOf(staffServicesSchema.safeParse({ services: [{ serviceId: id, durationOverride: 4 }] }))).toEqual(["services.0.durationOverride"]);
    expect(fieldsOf(staffServicesSchema.safeParse({ services: [{ serviceId: "nope" }] }))).toEqual(["services.0.serviceId"]);
  });
});

describe("business update", () => {
  it("any subset of the details; brand colour can be cleared; empty is refused", () => {
    expect(businessUpdateSchema.parse({ brandColor: null })).toEqual({ brandColor: null });
    expect(businessUpdateSchema.parse({ currency: " usd ", country: "in" })).toEqual({ currency: "USD", country: "IN" });
    expect(businessUpdateSchema.parse({ phone: "" })).toEqual({ phone: null });
    expect(fieldsOf(businessUpdateSchema.safeParse({ brandColor: "#12345" }))).toEqual(["brandColor"]);
    expect(fieldsOf(businessUpdateSchema.safeParse({ name: "   " }))).toEqual(["name"]);
    expect(businessUpdateSchema.safeParse({}).success).toBe(false);
  });
});
