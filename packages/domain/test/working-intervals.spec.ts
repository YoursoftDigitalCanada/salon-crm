// Phase 15: workingIntervals, the utilisation report's capacity: the time a staff member can be booked on a day
// (their shifts inside the branch's hours, less the break and their time off), the same rules as the slot engine.
import { localToInstant, minutesOf, union, workingIntervals } from "../src";

const TZ = "America/Toronto";
const at = (date: string, hhmm: string) => localToInstant(date, minutesOf(hhmm), TZ)!;
const hours = {
  isClosed: false,
  openTime: "09:00",
  closeTime: "17:00",
  breakStart: "12:00",
  breakEnd: "13:00",
};
const mins = (xs: { start: number; end: number }[]) =>
  xs.reduce((s, x) => s + (x.end - x.start) / 60_000, 0);

describe("workingIntervals", () => {
  it("no shifts: the branch's opening hours less its break", () => {
    const w = workingIntervals({ shifts: [], timeOff: [] }, "2026-12-08", TZ, hours, false);
    expect(w).toEqual([
      { start: at("2026-12-08", "09:00"), end: at("2026-12-08", "12:00") },
      { start: at("2026-12-08", "13:00"), end: at("2026-12-08", "17:00") },
    ]);
  });
  it("a shift inside the hours, less time off", () => {
    const shifts = [{ weekday: 2, startTime: "10:00", endTime: "16:00" }]; // 2026-12-08 is a Tuesday
    const timeOff = [{ start: at("2026-12-08", "14:00"), end: at("2026-12-08", "15:00") }];
    expect(mins(workingIntervals({ shifts, timeOff }, "2026-12-08", TZ, hours, false))).toBe(
      6 * 60 - 60 - 60,
    );
  });
  it("nothing on a closed day, a closure, or with no hours", () => {
    expect(workingIntervals({ shifts: [], timeOff: [] }, "2026-12-08", TZ, hours, true)).toEqual(
      [],
    );
    expect(
      workingIntervals(
        { shifts: [], timeOff: [] },
        "2026-12-08",
        TZ,
        { ...hours, isClosed: true },
        false,
      ),
    ).toEqual([]);
    expect(workingIntervals({ shifts: [], timeOff: [] }, "2026-12-08", TZ, null, false)).toEqual(
      [],
    );
  });
  it("counts real minutes on DST days (09:00–17:00 is still 8 hours)", () => {
    const open = { ...hours, breakStart: null, breakEnd: null };
    expect(mins(workingIntervals({ shifts: [], timeOff: [] }, "2026-03-08", TZ, open, false))).toBe(
      480,
    );
    expect(mins(workingIntervals({ shifts: [], timeOff: [] }, "2026-11-01", TZ, open, false))).toBe(
      480,
    );
  });
  it("overlapping shifts count once (their union)", () => {
    const shifts = [
      { weekday: 2, startTime: "09:00", endTime: "13:00" },
      { weekday: 2, startTime: "11:00", endTime: "15:00" },
    ];
    const open = { ...hours, breakStart: null, breakEnd: null };
    const w = workingIntervals({ shifts, timeOff: [] }, "2026-12-08", TZ, open, false);
    expect(w).toEqual([{ start: at("2026-12-08", "09:00"), end: at("2026-12-08", "15:00") }]);
    expect(mins(w)).toBe(6 * 60);
  });
  it("a shift's own break and the branch's break both come out; overlapping time off counts once", () => {
    const shifts = [
      { weekday: 2, startTime: "09:00", endTime: "17:00", breakStart: "10:00", breakEnd: "10:30" },
    ];
    const timeOff = [
      { start: at("2026-12-08", "15:00"), end: at("2026-12-08", "16:00") },
      { start: at("2026-12-08", "15:30"), end: at("2026-12-08", "16:30") },
    ];
    // 8 h − branch break 12–13 − shift break 10–10:30 − time off 15:00–16:30
    expect(mins(workingIntervals({ shifts, timeOff }, "2026-12-08", TZ, hours, false))).toBe(
      480 - 60 - 30 - 90,
    );
  });
  it("a shift counts only between its validFrom and validTo (both days included)", () => {
    const open = { ...hours, breakStart: null, breakEnd: null };
    const shifts = [
      { weekday: 2, startTime: "09:00", endTime: "12:00", validTo: "2026-12-07" },
      {
        weekday: 2,
        startTime: "13:00",
        endTime: "15:00",
        validFrom: "2026-12-08",
        validTo: "2026-12-08",
      },
      { weekday: 2, startTime: "15:00", endTime: "17:00", validFrom: "2026-12-09" },
    ];
    expect(workingIntervals({ shifts, timeOff: [] }, "2026-12-08", TZ, open, false)).toEqual([
      { start: at("2026-12-08", "13:00"), end: at("2026-12-08", "15:00") },
    ]);
    expect(mins(workingIntervals({ shifts, timeOff: [] }, "2026-12-01", TZ, open, false))).toBe(
      180,
    );
    expect(mins(workingIntervals({ shifts, timeOff: [] }, "2026-12-15", TZ, open, false))).toBe(
      120,
    );
  });
});

describe("union", () => {
  it("sorts and merges overlapping and touching intervals, drops empty ones", () => {
    expect(
      union([
        { start: 5, end: 8 },
        { start: 1, end: 3 },
        { start: 2, end: 4 },
        { start: 8, end: 9 },
        { start: 10, end: 10 },
      ]),
    ).toEqual([
      { start: 1, end: 4 },
      { start: 5, end: 9 },
    ]);
    expect(union([])).toEqual([]);
  });
});
