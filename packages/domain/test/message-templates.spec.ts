import {
  DEFAULT_TEMPLATES,
  isMarketingEvent,
  marketingFooter,
  MESSAGE_EVENT_KEYS,
  MESSAGE_EVENTS,
  MESSAGE_LOCALES,
  messageLocale,
  renderTemplate,
  unknownWords,
} from "../src/message-templates";

describe("message templates", () => {
  it("has the twelve events PLAN.md lists plus rebook_due (review log #66), package_expiring and membership_ending (#67), waitlist_offer (#68), running_late, daily_summary and staff_schedule (#69), call_link (#75), missed_call, call_voicemail and call_follow_up (Phase 13), a default for each in every language, using only the event's words", () => {
    expect(MESSAGE_EVENT_KEYS).toHaveLength(23);
    for (const l of MESSAGE_LOCALES)
      for (const e of MESSAGE_EVENT_KEYS) {
        const t = DEFAULT_TEMPLATES[l][e];
        expect(t.subject.trim()).not.toBe("");
        expect(t.body.trim()).not.toBe("");
        expect(unknownWords(e, `${t.subject} ${t.body}`)).toEqual([]);
        expect(t.body.length).toBeLessThanOrEqual(320);
      }
    expect(MESSAGE_EVENTS.birthday.marketing).toBe(true);
    expect(MESSAGE_EVENTS.reminder_24h.marketing).toBe(false);
    expect(MESSAGE_EVENTS.low_stock.audience).toBe("team");
  });

  it("fills in the words; a missing one leaves no double space or space before a full stop", () => {
    expect(renderTemplate("Hi {{first_name}}, {{service}} at {{ time }}.", { first_name: "Maya", service: "Cut", time: "10:00" })).toBe("Hi Maya, Cut at 10:00.");
    expect(renderTemplate("See you {{staff}}.", {})).toBe("See you.");
    expect(renderTemplate("A {{x}} B", { x: null })).toBe("A B");
    expect(renderTemplate("{{n}} left", { n: 0 })).toBe("0 left");
    // The text's own spacing stays (French puts a space before : and !).
    expect(renderTemplate("chez {{salon}} : {{service}} !", { salon: "Studio", service: "Coupe" })).toBe("chez Studio : Coupe !");
    expect(renderTemplate("avec {{staff}} !", { staff: "" })).toBe("avec !");
    // A value is put in as it is: never read as another word.
    expect(renderTemplate("{{first_name}}", { first_name: "{{salon}}", salon: "X" })).toBe("{{salon}}");
  });

  it("refuses words the event doesn't have, and broken braces", () => {
    expect(unknownWords("birthday", "Hi {{first_name}} on {{date}}")).toEqual(["date"]);
    expect(unknownWords("low_stock", "{{items}} at {{salon}}")).toEqual([]);
    expect(unknownWords("reminder_24h", "Hi {{First Name}}")).toEqual(["{{First Name}}"]);
    expect(unknownWords("reminder_24h", "Hi {{first_name}")).toEqual(["{{first_name}"]);
    expect(unknownWords("reminder_24h", "Hi first_name}}")).toEqual(["}}"]);
    expect(unknownWords("reminder_24h", "Hi {first_name}")).toEqual([]);
  });

  it("picks the client's language, then the salon's, else English", () => {
    expect(messageLocale("fr-CA", "en")).toBe("fr");
    expect(messageLocale(null, "hi")).toBe("hi");
    expect(messageLocale("de", undefined)).toBe("en");
    expect(messageLocale("de", "pt_BR")).toBe("pt");
  });
});

describe("marketing footer", () => {
  it("names the salon, how to reach it and the way out; leaves out what the salon hasn't filled in", () => {
    const who = { name: "Glow Studio", address: "12 MG Road, Bengaluru", phone: "+918041234567", website: "https://book.test/b/glow" };
    expect(marketingFooter("en", who, "https://book.test/unsubscribe/x.y")).toBe(
      "Sent by Glow Studio · 12 MG Road, Bengaluru · +918041234567 · https://book.test/b/glow\nUnsubscribe: https://book.test/unsubscribe/x.y",
    );
    expect(marketingFooter("fr", { name: "Glow", address: null, phone: " ", website: null }, "u")).toBe("Envoyé par Glow\nSe désabonner: u");
    for (const l of MESSAGE_LOCALES) expect(marketingFooter(l, { name: "S" }, "u")).toMatch(/S/);
  });
  it("knows which events are marketing", () => {
    expect(MESSAGE_EVENT_KEYS.filter(isMarketingEvent)).toEqual(["reactivation", "birthday", "rebook_due"]);
    expect(isMarketingEvent("channel_test")).toBe(false);
    // A campaign is the salon's own words, always marketing (review log #47).
    expect(isMarketingEvent("campaign")).toBe(true);
  });
});
