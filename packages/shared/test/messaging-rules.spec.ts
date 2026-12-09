import { inWeekIntervals, MESSAGING_RULES_DEFAULTS, type MessagingRules, messagingRulesSchema, type SmsHoursRange } from "../src/messaging-rules";

const week = (byDay: Partial<Record<number, SmsHoursRange[]>>) => Array.from({ length: 7 }, (_, d) => byDay[d] ?? []);
const withHours = (days: SmsHoursRange[][], enabled = true): MessagingRules => ({ ...MESSAGING_RULES_DEFAULTS, smsHours: { enabled, days } });
const issues = (v: unknown) => {
  const p = messagingRulesSchema.safeParse(v);
  return p.success ? {} : Object.fromEntries(p.error.issues.map((i) => [i.path.join("."), i.message]));
};

describe("messaging rules (Phase 18F)", () => {
  it("the defaults are valid and hold nothing", () => {
    expect(messagingRulesSchema.parse(MESSAGING_RULES_DEFAULTS)).toEqual(MESSAGING_RULES_DEFAULTS);
    expect(MESSAGING_RULES_DEFAULTS.automatedOn).toBe(true);
    expect(MESSAGING_RULES_DEFAULTS.smsHours.enabled).toBe(false);
    expect(MESSAGING_RULES_DEFAULTS.daySchedule.enabled).toBe(false);
  });

  it("an empty time (start = end) is refused", () => {
    expect(issues(withHours(week({ 1: [{ from: "09:00", to: "09:00" }] })))).toMatchObject({ "smsHours.days.1.0.to": "The end must differ from the start" });
    expect(issues(withHours(week({ 1: [{ from: "00:00", to: "24:00" }] })))).toEqual({});
  });

  it("overlapping times are refused, on the same day and across midnight and the week's end", () => {
    expect(issues(withHours(week({ 2: [{ from: "09:00", to: "12:00" }, { from: "11:00", to: "14:00" }] })))).toEqual({ "smsHours.days.2.1.from": "Overlaps another time" });
    // Monday 22:00–02:00 runs into Tuesday 01:00–05:00.
    expect(issues(withHours(week({ 1: [{ from: "22:00", to: "02:00" }], 2: [{ from: "01:00", to: "05:00" }] })))).toHaveProperty(["smsHours.days.2.0.from"]);
    // Saturday 23:00–01:00 runs into Sunday 00:30.
    expect(issues(withHours(week({ 6: [{ from: "23:00", to: "01:00" }], 0: [{ from: "00:30", to: "03:00" }] })))).toHaveProperty(["smsHours.days.0.0.from"]);
    // A long time that covers a later, not adjacent one.
    expect(Object.keys(issues(withHours(week({ 3: [{ from: "08:00", to: "20:00" }, { from: "09:00", to: "10:00" }, { from: "11:00", to: "12:00" }] }))))).toEqual(["smsHours.days.3.1.from", "smsHours.days.3.2.from"]);
    // Touching is fine.
    expect(issues(withHours(week({ 1: [{ from: "09:00", to: "12:00" }, { from: "12:00", to: "14:00" }] })))).toEqual({});
  });

  it("hours turned on need at least one time; turned off they may be empty", () => {
    expect(issues(withHours(week({})))).toEqual({ "smsHours.days": "Add at least one time, or turn sending hours off" });
    expect(issues(withHours(week({}), false))).toEqual({});
  });

  it("limits are whole numbers, 0 or more, and a client's day isn't more than their week", () => {
    const caps = (c: Partial<MessagingRules["smsCaps"]>) => ({ ...MESSAGING_RULES_DEFAULTS, smsCaps: { ...MESSAGING_RULES_DEFAULTS.smsCaps, ...c } });
    expect(issues(caps({ perDay: -1 }))).toEqual({ "smsCaps.perDay": "0 or more" });
    expect(issues(caps({ perClientDay: 1.5 }))).toEqual({ "smsCaps.perClientDay": "A whole number" });
    expect(issues(caps({ perClientDay: 3, perClientWeek: 2 }))).toEqual({ "smsCaps.perClientDay": "Can't be more than the weekly limit" });
    expect(issues(caps({ perDay: 0, perClientDay: 1, perClientWeek: 2 }))).toEqual({});
  });

  it("a day names a channel once, from WhatsApp and SMS", () => {
    const days = MESSAGING_RULES_DEFAULTS.daySchedule.days.map((d, i) => (i === 3 ? { email: false, chat: ["sms", "sms"] } : d));
    expect(issues({ ...MESSAGING_RULES_DEFAULTS, daySchedule: { enabled: true, days } })).toEqual({ "daySchedule.days.3.chat": "A channel is named twice" });
    const tg = MESSAGING_RULES_DEFAULTS.daySchedule.days.map((d, i) => (i === 3 ? { email: false, chat: ["telegram"] } : d));
    expect(issues({ ...MESSAGING_RULES_DEFAULTS, daySchedule: { enabled: true, days: tg } })).toHaveProperty(["daySchedule.days.3.chat.0"]);
  });

  it("a time past midnight covers the next morning", () => {
    const days = week({ 5: [{ from: "22:00", to: "02:00" }] });
    const at = (day: number, hh: number) => day * 1440 + hh * 60;
    expect(inWeekIntervals(days, at(5, 23))).toBe(true);
    expect(inWeekIntervals(days, at(6, 1))).toBe(true);
    expect(inWeekIntervals(days, at(6, 2))).toBe(false);
    expect(inWeekIntervals(days, at(5, 21))).toBe(false);
  });
});
