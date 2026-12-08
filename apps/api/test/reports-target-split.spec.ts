// Phase 15: a stylist's monthly target spread over the days adds up to the target exactly, whatever the month's length.
import { targetByDay } from "../src/modules/reports/reports.service";

const monthDates = (y: number, m: number) => {
  const n = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from(
    { length: n },
    (_, i) => `${y}-${String(m).padStart(2, "0")}-${String(i + 1).padStart(2, "0")}`,
  );
};
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe("targetByDay", () => {
  it.each([
    [2026, 2, 28],
    [2028, 2, 29],
    [2026, 4, 30],
    [2026, 12, 31],
  ])("%i-%i (%i days): the days add up to the monthly target exactly", (y, m, n) => {
    const dates = monthDates(y, m);
    expect(dates).toHaveLength(n);
    for (const monthly of [100_000, 99_999, 1, 0, 123_457, 3_100]) {
      const days = targetByDay(monthly, dates);
      expect(sum(days)).toBe(monthly);
      expect(Math.max(...days) - Math.min(...days)).toBeLessThanOrEqual(1); // spread evenly, a cent at most apart
    }
  });
  it("1000.00 over 31 days is 1000.00, not 1000.06", () => {
    expect(sum(targetByDay(100_000, monthDates(2026, 12)))).toBe(100_000);
  });
  it("a range across two months takes each month's share of its own days", () => {
    const dates = [...monthDates(2026, 11).slice(-2), ...monthDates(2026, 12).slice(0, 3)];
    const days = targetByDay(3_000, dates);
    expect(days.slice(0, 2)).toEqual([100, 100]); // 30.00 a month over 30 days
    expect(sum(days.slice(2))).toBe(sum(targetByDay(3_000, monthDates(2026, 12)).slice(0, 3)));
  });
});
