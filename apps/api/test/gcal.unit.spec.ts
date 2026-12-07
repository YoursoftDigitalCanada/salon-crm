// Which Google events count as a stylist's busy time, and the event ids we choose.
import { busyOf, eventIdFor } from "../src/modules/appointments/gcal-sync.service";

describe("busyOf", () => {
  const t = (iso: string) => Date.parse(iso);
  it("a timed event is busy from start to end", () => {
    expect(
      busyOf(
        {
          start: { dateTime: "2030-01-08T12:00:00+05:30" },
          end: { dateTime: "2030-01-08T13:00:00+05:30" },
        },
        "UTC",
      ),
    ).toEqual({
      start: t("2030-01-08T06:30:00Z"),
      end: t("2030-01-08T07:30:00Z"),
    });
  });
  it("free, cancelled and our own events don't count", () => {
    const e = {
      start: { dateTime: "2030-01-08T12:00:00Z" },
      end: { dateTime: "2030-01-08T13:00:00Z" },
    };
    expect(busyOf({ ...e, transparency: "transparent" }, "UTC")).toBeNull();
    expect(busyOf({ ...e, status: "cancelled" }, "UTC")).toBeNull();
    expect(busyOf({ ...e, extendedProperties: { private: { salonCrm: "1" } } }, "UTC")).toBeNull();
  });
  it("an all-day event runs midnight to midnight in the calendar's zone (DST day in New York is 23 h)", () => {
    expect(
      busyOf({ start: { date: "2030-01-08" }, end: { date: "2030-01-09" } }, "Asia/Kolkata"),
    ).toEqual({
      start: t("2030-01-07T18:30:00Z"),
      end: t("2030-01-08T18:30:00Z"),
    });
    const dst = busyOf(
      { start: { date: "2030-03-10" }, end: { date: "2030-03-11" } },
      "America/New_York",
    )!;
    expect(dst.end - dst.start).toBe(23 * 3_600_000);
  });
  it("broken or backwards times are ignored", () => {
    expect(
      busyOf({ start: { dateTime: "nope" }, end: { dateTime: "2030-01-08T13:00:00Z" } }, "UTC"),
    ).toBeNull();
    expect(
      busyOf(
        { start: { dateTime: "2030-01-08T13:00:00Z" }, end: { dateTime: "2030-01-08T12:00:00Z" } },
        "UTC",
      ),
    ).toBeNull();
    expect(
      busyOf({ start: { date: "08/01/2030" }, end: { date: "2030-01-09" } }, "UTC"),
    ).toBeNull();
    expect(busyOf({}, "UTC")).toBeNull();
  });
});

describe("eventIdFor", () => {
  it("is a valid Google event id (base32hex, 5–1024 chars) and the same every time", () => {
    const id = eventIdFor("6F1B2C4E-1111-4222-8333-944455556666");
    expect(id).toMatch(/^[a-v0-9]{5,1024}$/);
    expect(id).toBe(eventIdFor("6f1b2c4e-1111-4222-8333-944455556666"));
  });
});
