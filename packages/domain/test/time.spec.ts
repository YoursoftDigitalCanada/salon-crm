import {
  clock,
  daysBetween,
  localDate,
  localToInstant,
  minutesOf,
  offsetAt,
  weekdayOf,
} from "../src";

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

describe("time helpers", () => {
  it("converts a wall time in a zone without DST", () => {
    expect(iso(localToInstant("2026-03-10", 10 * 60, "Asia/Kolkata"))).toBe(
      "2026-03-10T04:30:00.000Z",
    );
    expect(offsetAt(Date.UTC(2026, 0, 1), "Asia/Kolkata")).toBe(330 * 60_000);
  });

  it("reports the hour skipped when New York springs forward as missing", () => {
    // 8 March 2026: 02:00 → 03:00
    expect(localToInstant("2026-03-08", 2 * 60 + 30, "America/New_York")).toBeNull();
    expect(iso(localToInstant("2026-03-08", 1 * 60 + 59, "America/New_York"))).toBe(
      "2026-03-08T06:59:00.000Z",
    );
    expect(iso(localToInstant("2026-03-08", 3 * 60, "America/New_York"))).toBe(
      "2026-03-08T07:00:00.000Z",
    );
  });

  it("takes the first of the two 01:30s when New York falls back", () => {
    // 1 November 2026: 02:00 EDT → 01:00 EST
    expect(iso(localToInstant("2026-11-01", 90, "America/New_York"))).toBe(
      "2026-11-01T05:30:00.000Z",
    );
    expect(iso(localToInstant("2026-11-01", 10 * 60, "America/New_York"))).toBe(
      "2026-11-01T15:00:00.000Z",
    );
  });

  it("handles midnight and a leap day", () => {
    expect(iso(localToInstant("2028-02-29", 0, "Asia/Kolkata"))).toBe("2028-02-28T18:30:00.000Z");
    expect(localDate(Date.parse("2028-02-28T18:30:00Z"), "Asia/Kolkata")).toBe("2028-02-29");
    expect(localDate(Date.parse("2028-02-28T18:29:59Z"), "Asia/Kolkata")).toBe("2028-02-28");
    expect(weekdayOf("2028-02-29")).toBe(2); // a Tuesday
    expect(daysBetween("2028-02-28", "2028-03-01")).toBe(2);
    expect(daysBetween("2027-02-28", "2027-03-01")).toBe(1);
  });

  it("formats and parses clock strings", () => {
    expect(minutesOf("09:30")).toBe(570);
    expect(clock(570)).toBe("09:30");
    expect(clock(0)).toBe("00:00");
    expect(weekdayOf("2026-12-06")).toBe(0); // Sunday
  });
});
