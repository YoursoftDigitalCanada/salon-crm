// Review item 5: calling hours. Every call 09:00–21:00 in the salon's zone; a Canadian salon's promotional call on a
// weekend only 10:00–18:00 (the coordinator's stricter reading, to be confirmed with the user).
import { callingHours, hoursText, inCallingWindow, nextCallingStart } from "../src/voice/calling-window";

const TO = "America/Toronto";
/** Toronto is UTC−5 in December. */
const at = (iso: string) => new Date(`${iso}-05:00`);

describe("callingHours", () => {
  it("a Canadian promotional call: Saturday and Sunday 10:00–18:00, weekdays 09:00–21:00", () => {
    const h = callingHours("CA", true);
    expect([0, 1, 5, 6].map((d) => h(d))).toEqual([
      { from: 600, until: 1080 },
      { from: 540, until: 1260 },
      { from: 540, until: 1260 },
      { from: 600, until: 1080 },
    ]);
    expect(callingHours("ca", true)(6)).toEqual({ from: 600, until: 1080 });
  });

  it("a service call in Canada, and any call in India or elsewhere: 09:00–21:00 every day", () => {
    for (const [country, promo] of [["CA", false], ["IN", true], ["IN", false], [null, true]] as const)
      for (const d of [0, 3, 6]) expect(callingHours(country, promo)(d)).toEqual({ from: 540, until: 1260 });
  });
});

describe("the window with Canada's weekend hours", () => {
  const ca = callingHours("CA", true);
  it("Saturday 09:30 is outside for a campaign, inside for a reminder", () => {
    expect(inCallingWindow(at("2026-12-12T09:30:00"), TO, ca)).toBe(false);
    expect(inCallingWindow(at("2026-12-12T09:30:00"), TO)).toBe(true);
    expect(hoursText(at("2026-12-12T09:30:00"), TO, ca)).toBe("10:00–18:00");
    expect(hoursText(at("2026-12-11T09:30:00"), TO, ca)).toBe("09:00–21:00");
  });

  it("18:00 is the end on a weekend (not included); 20:59 on Friday is still in", () => {
    expect(inCallingWindow(at("2026-12-13T17:59:00"), TO, ca)).toBe(true);
    expect(inCallingWindow(at("2026-12-13T18:00:00"), TO, ca)).toBe(false);
    expect(inCallingWindow(at("2026-12-11T20:59:00"), TO, ca)).toBe(true);
  });

  it("the next start: Saturday 08:00 → 10:00; Saturday 18:30 → Sunday 10:00; Sunday 19:00 → Monday 09:00; Friday 22:00 → Saturday 10:00", () => {
    expect(nextCallingStart(at("2026-12-12T08:00:00"), TO, ca)).toEqual(at("2026-12-12T10:00:00"));
    expect(nextCallingStart(at("2026-12-12T18:30:00"), TO, ca)).toEqual(at("2026-12-13T10:00:00"));
    expect(nextCallingStart(at("2026-12-13T19:00:00"), TO, ca)).toEqual(at("2026-12-14T09:00:00"));
    expect(nextCallingStart(at("2026-12-11T22:00:00"), TO, ca)).toEqual(at("2026-12-12T10:00:00"));
    // Without them: Saturday 09:00.
    expect(nextCallingStart(at("2026-12-11T22:00:00"), TO)).toEqual(at("2026-12-12T09:00:00"));
  });
});
