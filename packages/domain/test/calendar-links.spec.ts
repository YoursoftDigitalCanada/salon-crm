import { buildIcs, googleCalendarUrl, icsFold, icsStamp, icsText } from "../src";

const at = (iso: string) => Date.parse(iso);

describe("Add to Google Calendar link", () => {
  it("uses the salon's wall time and zone, with service, stylist and reference", () => {
    const url = new URL(
      googleCalendarUrl({
        businessName: "Glow & Co",
        serviceName: "Cut",
        staffName: "Asha",
        startsAt: at("2026-12-15T04:30:00Z"), // 10:00 in Kolkata
        endsAt: at("2026-12-15T05:00:00Z"),
        timezone: "Asia/Kolkata",
        address: "12 MG Road, Pune",
        reference: "A00012",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://calendar.google.com/calendar/render");
    expect(url.searchParams.get("action")).toBe("TEMPLATE");
    expect(url.searchParams.get("text")).toBe("Appointment at Glow & Co");
    expect(url.searchParams.get("dates")).toBe("20261215T100000/20261215T103000");
    expect(url.searchParams.get("ctz")).toBe("Asia/Kolkata");
    expect(url.searchParams.get("details")).toBe("Service: Cut\nWith: Asha\nBooking: A00012");
    expect(url.searchParams.get("location")).toBe("12 MG Road, Pune");
  });

  it("midnight is 00, and an appointment over midnight ends the next day", () => {
    const url = new URL(
      googleCalendarUrl({
        businessName: "B",
        serviceName: "S",
        startsAt: at("2026-12-15T23:30:00Z"),
        endsAt: at("2026-12-16T00:30:00Z"),
        timezone: "UTC",
      }),
    );
    expect(url.searchParams.get("dates")).toBe("20261215T233000/20261216T003000");
    expect(url.searchParams.has("location")).toBe(false);
  });
});

describe("ICS", () => {
  it("stamps, escaping and folding follow RFC 5545", () => {
    expect(icsStamp(at("2026-12-15T04:30:00.123Z"))).toBe("20261215T043000Z");
    expect(icsText("a,b;c\\d\ne")).toBe("a\\,b\\;c\\\\d\\ne");
    const long = "DESCRIPTION:" + "é".repeat(80);
    const folded = icsFold(long).split("\r\n");
    expect(folded.length).toBeGreaterThan(1);
    for (const l of folded) expect(new TextEncoder().encode(l).length).toBeLessThanOrEqual(75);
    expect(folded.slice(1).every((l) => l.startsWith(" "))).toBe(true);
    expect(folded.map((l, i) => (i ? l.slice(1) : l)).join("")).toBe(long);
  });

  it("a feed: calendar name, refresh hint, events in UTC, cancelled ones marked, CRLF endings", () => {
    const ics = buildIcs({
      name: "Asha · Glow",
      refreshMin: 15,
      now: at("2026-12-07T00:00:00Z"),
      events: [
        { uid: "a1@salon", startsAt: at("2026-12-15T04:30:00Z"), endsAt: at("2026-12-15T05:00:00Z"), title: "Cut, Ann", description: "Note: short", location: "Pune" },
        { uid: "a2@salon", startsAt: at("2026-12-16T04:30:00Z"), endsAt: at("2026-12-16T05:00:00Z"), title: "Colour", cancelled: true, updatedAt: at("2026-12-06T00:00:00Z") },
      ],
    });
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(ics.split("\r\n").filter((l) => l && !/^[A-Z-]+[:;]/.test(l) && !l.startsWith(" "))).toEqual([]);
    expect(ics).toContain("X-WR-CALNAME:Asha · Glow");
    expect(ics).toContain("REFRESH-INTERVAL;VALUE=DURATION:PT15M");
    expect(ics).toContain("DTSTART:20261215T043000Z");
    expect(ics).toContain("SUMMARY:Cut\\, Ann");
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(ics).toMatch(/UID:a2@salon[\s\S]*STATUS:CANCELLED/);
    // a later change has a higher SEQUENCE
    const seq = (s: string) => Number(/UID:a2@salon[\s\S]*?SEQUENCE:(\d+)/.exec(s)![1]);
    const later = buildIcs({ name: "x", events: [{ uid: "a2@salon", startsAt: 0, endsAt: 1, title: "t", updatedAt: at("2026-12-07T00:00:00Z") }] });
    expect(seq(later)).toBeGreaterThan(seq(ics));
  });
});
