import {
  type AvailabilityInput,
  availableSlots,
  localToInstant,
  minutesOf,
  pickLeastBusy,
  type ServiceSpec,
  type StaffSpec,
  workProblem,
} from "../src";

const TZ = "Asia/Kolkata";
const DAY = "2026-12-08"; // a Tuesday
const at = (hhmm: string, date = DAY, tz = TZ) => localToInstant(date, minutesOf(hhmm), tz)!;

const cut: ServiceSpec = {
  id: "cut",
  durationMin: 30,
  bufferBeforeMin: 0,
  bufferAfterMin: 0,
  capacity: 1,
  resourceIds: [],
};
const colour: ServiceSpec = {
  id: "colour",
  durationMin: 60,
  bufferBeforeMin: 0,
  bufferAfterMin: 15,
  capacity: 1,
  resourceIds: [],
};
const yoga: ServiceSpec = {
  id: "yoga",
  durationMin: 60,
  bufferBeforeMin: 0,
  bufferAfterMin: 0,
  capacity: 3,
  resourceIds: [],
};
const facial: ServiceSpec = {
  id: "facial",
  durationMin: 30,
  bufferBeforeMin: 0,
  bufferAfterMin: 0,
  capacity: 1,
  resourceIds: ["room1", "room2"],
};

const person = (id: string, over: Partial<StaffSpec> = {}): StaffSpec => ({
  id,
  shifts: [],
  timeOff: [],
  busy: [],
  services: { cut: {}, colour: {}, yoga: {}, facial: {} },
  ...over,
});

const base = (over: Partial<AvailabilityInput> = {}): AvailabilityInput => ({
  date: DAY,
  timezone: TZ,
  now: Date.parse("2026-12-01T00:00:00Z"),
  settings: { slotIntervalMin: 30, minNoticeMin: 60, maxAdvanceDays: 60 },
  hours: { isClosed: false, openTime: "09:00", closeTime: "12:00" },
  closed: false,
  services: [cut],
  staff: [person("ann")],
  resources: [],
  ...over,
});

const times = (input: AvailabilityInput) => availableSlots(input).slots.map((s) => s.time);

describe("availableSlots: opening hours", () => {
  it("offers every interval that fits inside opening hours", () => {
    expect(times(base())).toEqual(["09:00", "09:30", "10:00", "10:30", "11:00", "11:30"]);
  });

  it("returns the UTC instant and the end of the chain", () => {
    const s = availableSlots(base()).slots[0]!;
    expect(new Date(s.startsAt).toISOString()).toBe("2026-12-08T03:30:00.000Z");
    expect(s.endsAt - s.startsAt).toBe(30 * 60_000);
    expect(s.options).toEqual([
      {
        staffId: "ann",
        items: [
          {
            serviceId: "cut",
            staffId: "ann",
            resourceId: null,
            startsAt: s.startsAt,
            endsAt: s.endsAt,
          },
        ],
      },
    ]);
  });

  it("drops starts that would run past closing or into the break", () => {
    const r = base({
      services: [colour],
      hours: {
        isClosed: false,
        openTime: "09:00",
        closeTime: "13:00",
        breakStart: "11:00",
        breakEnd: "11:30",
      },
    });
    // 60 min + 15 min clean-up must fit: 09:00–10:15 ok, 09:30–10:45 ok, 10:00–11:15 hits the break; after it 11:30–12:45 ok
    expect(times(r)).toEqual(["09:00", "09:30", "11:30"]);
  });

  it("is closed on a closed day, a holiday, or without hours", () => {
    expect(
      availableSlots(base({ hours: { isClosed: true, openTime: null, closeTime: null } })),
    ).toEqual({ slots: [], reason: "closed" });
    expect(availableSlots(base({ closed: true })).reason).toBe("closed");
    expect(availableSlots(base({ hours: null })).reason).toBe("closed");
  });

  it("aligns slots to the interval even when the salon opens off the grid", () => {
    expect(
      times(base({ hours: { isClosed: false, openTime: "09:10", closeTime: "10:30" } })),
    ).toEqual(["09:30", "10:00"]);
  });

  it("uses a 15-minute grid when the salon asks for it", () => {
    expect(
      times(
        base({
          settings: { slotIntervalMin: 15, minNoticeMin: 0, maxAdvanceDays: 60 },
          hours: { isClosed: false, openTime: "09:00", closeTime: "10:00" },
        }),
      ),
    ).toEqual(["09:00", "09:15", "09:30"]);
  });
});

describe("availableSlots: booking window", () => {
  it("keeps the minimum notice from now", () => {
    const now = at("09:10"); // the same morning
    expect(times(base({ now }))).toEqual(["10:30", "11:00", "11:30"]);
  });

  it("refuses dates in the past and beyond the advance limit", () => {
    expect(availableSlots(base({ now: Date.parse("2026-12-09T00:00:00Z") })).reason).toBe("past");
    expect(
      availableSlots(
        base({ settings: { slotIntervalMin: 30, minNoticeMin: 60, maxAdvanceDays: 5 } }),
      ).reason,
    ).toBe("too_far");
    expect(
      availableSlots(
        base({ settings: { slotIntervalMin: 30, minNoticeMin: 60, maxAdvanceDays: 7 } }),
      ).reason,
    ).toBeNull();
  });

  it("judges 'today' in the salon's zone, not UTC", () => {
    // 20:00 UTC on the 7th is already 01:30 on the 8th in India: the 8th is today, the 7th is past
    const now = Date.parse("2026-12-07T20:00:00Z");
    expect(availableSlots(base({ now })).reason).toBeNull();
    expect(availableSlots(base({ now, date: "2026-12-07" })).reason).toBe("past");
  });
});

describe("availableSlots: staff", () => {
  it("follows a staff member's shift and its break when they have shifts", () => {
    const ann = person("ann", {
      shifts: [
        {
          weekday: 2,
          startTime: "10:00",
          endTime: "14:00",
          breakStart: "10:30",
          breakEnd: "11:00",
        },
      ],
    });
    expect(times(base({ staff: [ann] }))).toEqual(["10:00", "11:00", "11:30"]);
  });

  it("has no hours for someone whose shifts are all on other days", () => {
    const ann = person("ann", { shifts: [{ weekday: 3, startTime: "09:00", endTime: "17:00" }] });
    expect(times(base({ staff: [ann] }))).toEqual([]);
  });

  it("ignores shifts outside their valid dates", () => {
    const old = { weekday: 2, startTime: "09:00", endTime: "10:00", validTo: "2026-12-01" };
    const now = { weekday: 2, startTime: "11:00", endTime: "12:00", validFrom: "2026-12-02" };
    expect(times(base({ staff: [person("ann", { shifts: [old, now] })] }))).toEqual([
      "11:00",
      "11:30",
    ]);
  });

  it("removes time off and existing bookings", () => {
    const ann = person("ann", {
      timeOff: [{ start: at("09:00"), end: at("10:00") }],
      busy: [{ start: at("11:00"), end: at("11:30") }],
    });
    expect(times(base({ staff: [ann] }))).toEqual(["10:00", "10:30", "11:30"]);
  });

  it("keeps an existing booking's buffers clear", () => {
    // someone else's colour 10:00–11:00 + 15 min clean-up blocks until 11:15
    const ann = person("ann", { busy: [{ start: at("10:00"), end: at("11:15") }] });
    expect(times(base({ staff: [ann] }))).toEqual(["09:00", "09:30", "11:30"]);
  });

  it("only offers staff who do every service asked for", () => {
    const bo = person("bo", { services: { cut: {} } });
    const r = availableSlots(base({ services: [cut, colour], staff: [bo] }));
    expect(r).toEqual({ slots: [], reason: "no_staff" });
  });

  it("uses a staff member's own duration for a service", () => {
    const slow = person("ann", { services: { cut: { durationMin: 60 } } });
    expect(times(base({ staff: [slow] }))).toEqual(["09:00", "09:30", "10:00", "10:30", "11:00"]);
    const s = availableSlots(base({ staff: [slow] })).slots[0]!;
    expect(s.endsAt - s.startsAt).toBe(60 * 60_000);
  });

  it("'any stylist' is the union, with everyone who can take each slot", () => {
    const ann = person("ann", { busy: [{ start: at("09:00"), end: at("10:00") }] });
    const bo = person("bo", { busy: [{ start: at("11:00"), end: at("12:00") }] });
    const slots = availableSlots(base({ staff: [ann, bo] })).slots;
    expect(slots.map((s) => [s.time, s.options.map((o) => o.staffId)])).toEqual([
      ["09:00", ["bo"]],
      ["09:30", ["bo"]],
      ["10:00", ["ann", "bo"]],
      ["10:30", ["ann", "bo"]],
      ["11:00", ["ann"]],
      ["11:30", ["ann"]],
    ]);
  });

  it("assigns 'any stylist' to the least busy one, then the first listed", () => {
    const ann = person("ann", { busy: [{ start: at("09:00"), end: at("10:00") }] });
    const bo = person("bo", { busy: [{ start: at("11:30"), end: at("12:00") }] });
    const cy = person("cy");
    const staff = [ann, bo, cy];
    const slot = availableSlots(base({ staff })).slots.find((s) => s.time === "10:00")!;
    const day = { start: at("00:00"), end: at("00:00", "2026-12-09") };
    expect(pickLeastBusy(slot.options, staff, day)?.staffId).toBe("cy");
    expect(pickLeastBusy(slot.options.slice(0, 2), staff, day)?.staffId).toBe("bo");
    expect(pickLeastBusy([], staff, day)).toBeUndefined();
  });
});

describe("availableSlots: several services in a row", () => {
  it("chains them back to back with the buffers between", () => {
    // colour 60 + 15 clean-up, then cut 30 = 105 minutes blocked
    const r = availableSlots(base({ services: [colour, cut] }));
    expect(r.slots.map((s) => s.time)).toEqual(["09:00", "09:30", "10:00"]);
    const items = r.slots[0]!.options[0]!.items;
    expect(
      items.map((i) => [
        i.serviceId,
        new Date(i.startsAt).toISOString(),
        new Date(i.endsAt).toISOString(),
      ]),
    ).toEqual([
      ["colour", "2026-12-08T03:30:00.000Z", "2026-12-08T04:30:00.000Z"],
      ["cut", "2026-12-08T04:45:00.000Z", "2026-12-08T05:15:00.000Z"],
    ]);
  });

  it("puts the next service's prep time before it", () => {
    const prep: ServiceSpec = { ...cut, id: "prep", bufferBeforeMin: 10 };
    const r = availableSlots(
      base({ services: [cut, prep], staff: [person("ann", { services: { cut: {}, prep: {} } })] }),
    );
    const [a, b] = r.slots[0]!.options[0]!.items;
    expect(b!.startsAt - a!.endsAt).toBe(10 * 60_000);
    // the first service's own prep must also fit after opening: 09:00 − 10 min would be before opening
    const r2 = availableSlots(
      base({ services: [prep], staff: [person("ann", { services: { prep: {} } })] }),
    );
    expect(r2.slots[0]!.time).toBe("09:30");
  });

  it("refuses a chain that a booking in the middle would break", () => {
    const ann = person("ann", { busy: [{ start: at("10:15"), end: at("10:45") }] });
    expect(times(base({ services: [colour, cut], staff: [ann] }))).toEqual([]);
    expect(times(base({ services: [cut], staff: [ann] }))).toEqual([
      "09:00",
      "09:30",
      "11:00",
      "11:30",
    ]);
  });
});

describe("availableSlots: rooms and equipment", () => {
  it("needs any one of the listed rooms to be free, and says which", () => {
    const resources = [
      { id: "room1", busy: [{ start: at("09:00"), end: at("10:00") }] },
      { id: "room2", busy: [{ start: at("09:00"), end: at("09:30") }] },
    ];
    const r = availableSlots(base({ services: [facial], resources }));
    expect(r.slots.map((s) => [s.time, s.options[0]!.items[0]!.resourceId])).toEqual([
      ["09:30", "room2"],
      ["10:00", "room1"],
      ["10:30", "room1"],
      ["11:00", "room1"],
      ["11:30", "room1"],
    ]);
  });

  it("has nothing when no listed room is usable at the branch", () => {
    expect(times(base({ services: [facial], resources: [{ id: "other", busy: [] }] }))).toEqual([]);
  });
});

describe("availableSlots: group services", () => {
  it("shares the time with other places in the same class, up to capacity", () => {
    const one = { start: at("09:00"), end: at("10:00"), group: true };
    const ann2 = person("ann", { busy: [one, { ...one }] });
    expect(times(base({ services: [yoga], staff: [ann2] }))[0]).toBe("09:00");
    const ann3 = person("ann", { busy: [one, { ...one }, { ...one }] });
    expect(times(base({ services: [yoga], staff: [ann3] }))[0]).toBe("10:00");
  });

  it("does not share the time with a one-to-one booking", () => {
    const ann = person("ann", { busy: [{ start: at("09:00"), end: at("09:30") }] });
    expect(times(base({ services: [yoga], staff: [ann] }))[0]).toBe("09:30");
  });

  it("a one-to-one booking can't go over a class", () => {
    const ann = person("ann", { busy: [{ start: at("09:00"), end: at("10:00"), group: true }] });
    expect(times(base({ services: [cut], staff: [ann] }))[0]).toBe("10:00");
  });
});

describe("availableSlots: daylight saving", () => {
  const NY = "America/New_York";
  it("skips the hour that doesn't exist when clocks go forward", () => {
    const r = availableSlots(
      base({
        timezone: NY,
        date: "2026-03-08",
        now: Date.parse("2026-03-01T00:00:00Z"),
        hours: { isClosed: false, openTime: "01:00", closeTime: "04:00" },
      }),
    );
    // no 02:00 or 02:30 that day; 01:30 + 30 real minutes ends at 03:00 on the clock, still before closing
    expect(r.slots.map((s) => s.time)).toEqual(["01:00", "01:30", "03:00", "03:30"]);
    const s130 = r.slots[1]!;
    expect(new Date(s130.endsAt).toISOString()).toBe("2026-03-08T07:00:00.000Z"); // 03:00 EDT
  });

  it("keeps real durations across the change: a 30-minute cut is 30 minutes of real time", () => {
    const r = availableSlots(
      base({
        timezone: NY,
        date: "2026-11-01",
        now: Date.parse("2026-10-25T00:00:00Z"),
        hours: { isClosed: false, openTime: "09:00", closeTime: "10:00" },
      }),
    );
    expect(r.slots.map((s) => [s.time, new Date(s.startsAt).toISOString()])).toEqual([
      ["09:00", "2026-11-01T14:00:00.000Z"],
      ["09:30", "2026-11-01T14:30:00.000Z"],
    ]);
  });

  it("gives a day that loses an hour one hour less", () => {
    const hours = { isClosed: false, openTime: "00:00", closeTime: "23:59" };
    const one = (date: string) =>
      availableSlots(
        base({
          timezone: NY,
          date,
          now: Date.parse("2026-01-01T00:00:00Z"),
          hours,
          settings: { slotIntervalMin: 60, minNoticeMin: 0, maxAdvanceDays: 365 },
        }),
      ).slots.length;
    expect(one("2026-03-07")).toBe(24); // 00:00 … 23:00 (a 30-minute cut at 23:00 ends by 23:59)
    expect(one("2026-03-08")).toBe(23); // no 02:00
  });
});

describe("workProblem: moving an appointment by hand", () => {
  const r = (from: string, to: string) => ({ start: at(from), end: at(to) });
  const shifted = person("asha", {
    shifts: [
      { weekday: 2, startTime: "12:00", endTime: "18:00", breakStart: "14:00", breakEnd: "14:30" },
    ],
    timeOff: [r("16:00", "17:00")],
  });
  const hours = { isClosed: false, openTime: "09:00", closeTime: "20:00" };
  const input = base({ hours, staff: [shifted, person("bela")] });

  it("accepts times inside the stylist's shift", () => {
    expect(workProblem(input, "asha", [r("12:00", "13:00"), r("13:00", "14:00")])).toBeNull();
    expect(workProblem(input, "bela", [r("10:00", "10:30")])).toBeNull(); // no shifts: the opening hours
  });

  it("refuses the shift's break, before the shift and past closing", () => {
    expect(workProblem(input, "asha", [r("13:45", "14:15")])).toBe("hours");
    expect(workProblem(input, "asha", [r("11:30", "12:30")])).toBe("hours");
    expect(workProblem(input, "bela", [r("19:45", "20:15")])).toBe("hours");
  });

  it("says when the stylist is off, before the hours", () => {
    expect(workProblem(input, "asha", [r("16:30", "17:00")])).toBe("time_off");
    // a later service in the same appointment that runs into time off counts too
    expect(workProblem(input, "asha", [r("15:00", "15:30"), r("15:45", "16:15")])).toBe("time_off");
  });

  it("says when the salon is closed or the stylist can't take bookings here", () => {
    expect(
      workProblem(base({ hours, closed: true, staff: [shifted] }), "asha", [r("12:00", "13:00")]),
    ).toBe("closed");
    expect(
      workProblem(base({ hours: null, staff: [shifted] }), "asha", [r("12:00", "13:00")]),
    ).toBe("closed");
    expect(workProblem(input, "carla", [r("12:00", "13:00")])).toBe("no_staff");
  });
});
