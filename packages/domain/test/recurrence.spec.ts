import { fromRRule, localToInstant, seriesDates, toRRule } from "../src";

const dates = (first: string, r: Parameters<typeof seriesDates>[1]) =>
  seriesDates(first, r).map((o) => o.date);

describe("seriesDates", () => {
  it("repeats by the week, across months and years", () => {
    expect(dates("2026-12-15", { every: 2, unit: "week", count: 4 })).toEqual([
      "2026-12-15",
      "2026-12-29",
      "2027-01-12",
      "2027-01-26",
    ]);
  });

  it("repeats by the month on the same day, skipping months without it (like RRULE)", () => {
    expect(seriesDates("2027-01-31", { every: 1, unit: "month", count: 4 })).toEqual([
      { n: 0, date: "2027-01-31", month: "2027-01" },
      { n: 1, date: null, month: "2027-02" },
      { n: 2, date: "2027-03-31", month: "2027-03" },
      { n: 3, date: null, month: "2027-04" },
    ]);
    // 29 February only in leap years
    expect(dates("2027-12-29", { every: 2, unit: "month", count: 2 })).toEqual([
      "2027-12-29",
      "2028-02-29",
    ]);
    expect(dates("2026-12-29", { every: 2, unit: "month", count: 2 })).toEqual([
      "2026-12-29",
      null,
    ]);
    expect(dates("2026-11-15", { every: 3, unit: "month", count: 3 })).toEqual([
      "2026-11-15",
      "2027-02-15",
      "2027-05-15",
    ]);
  });

  it("keeps the wall-clock time across a daylight-saving change", () => {
    const ny = "America/New_York";
    const [a, b] = dates("2026-03-02", { every: 1, unit: "week", count: 2 }).map((d) =>
      localToInstant(d!, 10 * 60, ny)!,
    );
    // 10:00 both times: 7 days minus the hour the clocks skip on 8 March
    expect(b! - a!).toBe(7 * 86_400_000 - 3_600_000);
  });
});

describe("RRULE", () => {
  it("writes and reads the subset we use", () => {
    const r = { every: 2, unit: "week", count: 6 } as const;
    expect(toRRule(r)).toBe("FREQ=WEEKLY;INTERVAL=2;COUNT=6");
    expect(fromRRule(toRRule(r))).toEqual(r);
    expect(fromRRule("FREQ=MONTHLY;COUNT=3")).toEqual({ unit: "month", every: 1, count: 3 });
    expect(fromRRule("FREQ=DAILY;COUNT=3")).toBeNull();
    expect(fromRRule("FREQ=WEEKLY;INTERVAL=0;COUNT=3")).toBeNull();
  });
});
