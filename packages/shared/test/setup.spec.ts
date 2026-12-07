import { bookingSettingsSchema, branchCreateSchema, closureCreateSchema, closureUpdateSchema, dateSchema, taxPercentSchema, taxRateCreateSchema } from "../src";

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
  it("defaults: inclusive, not the default rate", () => expect(taxRateCreateSchema.parse({ name: "GST", rate: "18" })).toEqual({ name: "GST", rate: "18", isInclusive: true, isDefault: false }));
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
