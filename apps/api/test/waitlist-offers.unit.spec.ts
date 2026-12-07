// The waitlist offer job's small rules: time of day, the days looked at, and the times a client turned down.
import {
  datesBetween,
  fitsTimeOfDay,
  passedOf,
  withPassed,
} from "../src/modules/appointments/waitlist-offers.service";

describe("waitlist offer rules", () => {
  it("time of day: mornings before 12, afternoons 12–17, evenings from 17", () => {
    expect(["09:00", "11:45", "12:00"].map((t) => fitsTimeOfDay("morning", t))).toEqual([
      true,
      true,
      false,
    ]);
    expect(["11:45", "12:00", "16:45", "17:00"].map((t) => fitsTimeOfDay("afternoon", t))).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(["16:45", "17:00", "23:30"].map((t) => fitsTimeOfDay("evening", t))).toEqual([
      false,
      true,
      true,
    ]);
    expect(
      ["00:00", "12:00", "23:45"].every((t) => fitsTimeOfDay("any", t) && fitsTimeOfDay(null, t)),
    ).toBe(true);
    expect(fitsTimeOfDay("lunch", "13:00")).toBe(true); // an unknown wish is read as any time
  });

  it("the days between two dates, both included, across a month end", () => {
    expect(datesBetween("2026-12-30", "2027-01-02")).toEqual([
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
    ]);
    expect(datesBetween("2026-12-08", "2026-12-08")).toEqual(["2026-12-08"]);
    expect(datesBetween("2026-12-09", "2026-12-08")).toEqual([]);
  });

  it("turned-down times: added in order, the last 50 kept, nothing added without an offer", () => {
    const at = new Date("2026-12-15T04:30:00.000Z");
    expect(withPassed([], "s1", at)).toEqual([{ staffId: "s1", startsAt: at.toISOString() }]);
    expect(withPassed(null, null, null)).toEqual([]);
    expect(passedOf("junk")).toEqual([]);
    let list: unknown = [];
    for (let i = 0; i < 55; i++) list = withPassed(list, `s${i}`, at);
    expect(passedOf(list)).toHaveLength(50);
    expect(passedOf(list)[0]!.staffId).toBe("s5");
  });
});
