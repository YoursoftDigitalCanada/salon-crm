import { DEFAULT_TEMPLATES, MESSAGE_EVENT_KEYS, MESSAGE_LOCALES, toWaBody, WA_REMINDER_BUTTONS, waCategory, waTemplateName } from "../src";

describe("WhatsApp templates from the salon's words", () => {
  it("turns words into positional slots, in order, keeping which word fills each", () => {
    expect(toWaBody("reminder_24h", "Hi {{client_name}}, see you {{date}} at {{time}} with {{ staff }}. Reply to change it.")).toEqual({
      ok: true,
      text: "Hi {{1}}, see you {{2}} at {{3}} with {{4}}. Reply to change it.",
      params: ["client_name", "date", "time", "staff"],
    });
    // The same word twice is two slots, filled the same.
    expect(toWaBody("thank_you", "Thanks {{client_name}}! {{salon}} hopes to see you, {{client_name}}, soon.")).toMatchObject({ params: ["client_name", "salon", "client_name"] });
    expect(toWaBody("thank_you", "Thank you for coming.")).toEqual({ ok: true, text: "Thank you for coming.", params: [] });
  });

  it("refuses what Meta's review refuses, and words the event doesn't have", () => {
    expect(toWaBody("reminder_24h", "{{client_name}}, see you soon")).toMatchObject({ ok: false, error: expect.stringContaining("starts or ends") });
    expect(toWaBody("reminder_24h", "See you soon {{client_name}}  ")).toMatchObject({ ok: false, error: expect.stringContaining("starts or ends") });
    expect(toWaBody("reminder_24h", "On {{date}} {{time}} at the salon")).toMatchObject({ ok: false, error: expect.stringContaining("side by side") });
    expect(toWaBody("reminder_24h", "Hi {{amount}} there")).toEqual({ ok: false, error: "This isn't a word this message can use: amount" });
    expect(toWaBody("reminder_24h", "   ")).toEqual({ ok: false, error: "Write the message" });
    expect(toWaBody("reminder_24h", `Hi ${"x".repeat(1030)}`)).toEqual({ ok: false, error: "WhatsApp allows at most 1024 characters" });
  });

  it("every default text, in every language, can be a WhatsApp template", () => {
    for (const l of MESSAGE_LOCALES) for (const e of MESSAGE_EVENT_KEYS) expect([l, e, toWaBody(e, DEFAULT_TEMPLATES[l][e].body).ok]).toEqual([l, e, true]);
  });

  it("names, categories and buttons follow Meta's limits", () => {
    expect(waTemplateName("reminder_24h", 2)).toBe("reminder_24h_v2");
    expect(waTemplateName("reminder_24h", 1)).toMatch(/^[a-z0-9_]+$/);
    expect(waCategory("birthday")).toBe("MARKETING");
    expect(waCategory("reminder_1h")).toBe("UTILITY");
    for (const b of Object.values(WA_REMINDER_BUTTONS)) {
      expect(b.every((x) => x.length >= 1 && x.length <= 25)).toBe(true);
      expect(new Set(b).size).toBe(3);
    }
  });
});
