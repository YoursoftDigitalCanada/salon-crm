// Phase 18F: the SMS hours on the salon's wall clock: daylight-saving days, zones either side of UTC, times past
// midnight and past the week's end. No database.
import type { SmsHoursRange } from "@salon/shared";
import { counterDays, inSmsHours, nextSmsStart } from "../src/modules/messaging/rules-time";

const every = (r: SmsHoursRange[]) => Array.from({ length: 7 }, () => r);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const t = (s: string) => Date.parse(s);

describe("SMS hours on the wall clock", () => {
  const nineToEight = every([{ from: "09:00", to: "20:00" }]);

  it("Toronto, the night clocks go forward (8 March 2026): the next 09:00 is EDT", () => {
    // 01:30 EST = 06:30Z; 09:00 EDT = 13:00Z.
    expect(inSmsHours(t("2026-03-08T06:30:00Z"), "America/Toronto", nineToEight)).toBe(false);
    expect(iso(nextSmsStart(t("2026-03-08T06:30:00Z"), "America/Toronto", nineToEight))).toBe("2026-03-08T13:00:00.000Z");
    // The day before: 09:00 EST = 14:00Z.
    expect(iso(nextSmsStart(t("2026-03-07T06:30:00Z"), "America/Toronto", nineToEight))).toBe("2026-03-07T14:00:00.000Z");
  });

  it("a start the clocks skip becomes the first minute after it", () => {
    const skipped = every([{ from: "02:30", to: "04:00" }]);
    // 01:59 EST on 8 March → 02:30 doesn't exist; 03:00 EDT = 07:00Z.
    expect(iso(nextSmsStart(t("2026-03-08T06:59:00Z"), "America/Toronto", skipped))).toBe("2026-03-08T07:00:00.000Z");
    expect(inSmsHours(t("2026-03-08T07:00:00Z"), "America/Toronto", skipped)).toBe(true);
  });

  it("Toronto, the night clocks go back (1 November 2026): both 01:30s are inside 01:00–02:00, and the next 09:00 is EST", () => {
    const one = every([{ from: "01:00", to: "02:00" }]);
    expect(inSmsHours(t("2026-11-01T05:30:00Z"), "America/Toronto", one)).toBe(true); // 01:30 EDT
    expect(inSmsHours(t("2026-11-01T06:30:00Z"), "America/Toronto", one)).toBe(true); // 01:30 EST
    expect(inSmsHours(t("2026-11-01T07:30:00Z"), "America/Toronto", one)).toBe(false); // 02:30 EST
    expect(iso(nextSmsStart(t("2026-11-01T06:30:00Z"), "America/Toronto", nineToEight))).toBe("2026-11-01T14:00:00.000Z");
  });

  it("India (+05:30): 21:00 there is 15:30Z; the next start is tomorrow's 09:00 there", () => {
    expect(inSmsHours(t("2026-12-09T15:30:00Z"), "Asia/Kolkata", nineToEight)).toBe(false);
    expect(inSmsHours(t("2026-12-09T14:29:00Z"), "Asia/Kolkata", nineToEight)).toBe(true); // 19:59
    expect(iso(nextSmsStart(t("2026-12-09T15:30:00Z"), "Asia/Kolkata", nineToEight))).toBe("2026-12-10T03:30:00.000Z");
  });

  it("the weekday is the salon's: 23:30Z on a Saturday is already Sunday in Kiritimati (+14)", () => {
    // Sundays closed, Monday 09:00 (+14) = Sunday 19:00Z.
    const weekdays = [[], ...Array.from({ length: 6 }, () => [{ from: "09:00", to: "20:00" }])];
    expect(inSmsHours(t("2026-12-12T23:30:00Z"), "Pacific/Kiritimati", weekdays)).toBe(false); // Sunday 13:30 there
    expect(iso(nextSmsStart(t("2026-12-12T23:30:00Z"), "Pacific/Kiritimati", weekdays))).toBe("2026-12-13T19:00:00.000Z");
    // Honolulu (−10): the same instant is Saturday 13:30 there, inside.
    expect(inSmsHours(t("2026-12-12T23:30:00Z"), "Pacific/Honolulu", weekdays)).toBe(true);
  });

  it("a time past midnight: Friday 22:00–02:00 covers Saturday 01:30, and Saturday night runs into Sunday", () => {
    const fri = [[], [], [], [], [], [{ from: "22:00", to: "02:00" }], [{ from: "23:00", to: "01:00" }]];
    // 11 Dec 2026 is a Friday. UTC zone for clarity.
    expect(inSmsHours(t("2026-12-12T01:30:00Z"), "UTC", fri)).toBe(true);
    expect(inSmsHours(t("2026-12-12T02:00:00Z"), "UTC", fri)).toBe(false);
    expect(iso(nextSmsStart(t("2026-12-12T02:00:00Z"), "UTC", fri))).toBe("2026-12-12T23:00:00.000Z");
    expect(inSmsHours(t("2026-12-13T00:30:00Z"), "UTC", fri)).toBe(true); // Sunday 00:30
    expect(inSmsHours(t("2026-12-13T01:00:00Z"), "UTC", fri)).toBe(false);
    expect(iso(nextSmsStart(t("2026-12-13T01:00:00Z"), "UTC", fri))).toBe("2026-12-18T22:00:00.000Z");
  });

  it("the counters' day and week (Monday to Sunday) are the salon's", () => {
    expect(counterDays(t("2026-12-13T20:00:00Z"), "Asia/Kolkata")).toEqual({ day: "2026-12-14", week: "2026-12-14" }); // Monday 01:30 IST
    expect(counterDays(t("2026-12-13T20:00:00Z"), "America/Toronto")).toEqual({ day: "2026-12-13", week: "2026-12-07" }); // Sunday
  });
});
