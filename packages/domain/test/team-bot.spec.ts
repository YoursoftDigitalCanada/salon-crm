import { MESSAGE_LOCALES, parseTeamCommand, renderTemplate, scheduleLine, TEAM_BOT_REPLIES } from "../src";

describe("the team's WhatsApp bot (review log #69)", () => {
  it("reads a link code, the commands in the six languages, and late with its minutes", () => {
    expect(parseTeamCommand("LINK 7KQ2M9XD")).toEqual({ kind: "link", code: "7KQ2M9XD" });
    expect(parseTeamCommand("  link   7kq2m9xd ")).toEqual({ kind: "link", code: "7KQ2M9XD" });
    // Not the alphabet (0, O, 1, I, L) or not 8 long: not a code.
    for (const t of ["LINK 7KQ2M9X0", "LINK 7KQ2M9X", "LINK 7KQ2M9XDD", "LINK"]) expect(parseTeamCommand(t)).toBeNull();
    for (const t of ["today", "Today", "/today", "aujourd'hui", "hoy", "hoje", "oggi", "आज"]) expect(parseTeamCommand(t)).toEqual({ kind: "today" });
    for (const t of ["tomorrow", "Demain", "mañana", "amanhã", "domani", "कल"]) expect(parseTeamCommand(t)).toEqual({ kind: "tomorrow" });
    for (const t of ["done", "DONE", "fini", "listo", "feito", "fatto", "हो गया"]) expect(parseTeamCommand(t)).toEqual({ kind: "done" });
    for (const t of ["help", "aide", "ayuda", "ajuda", "aiuto", "मदद"]) expect(parseTeamCommand(t)).toEqual({ kind: "help" });
    expect(parseTeamCommand("STOP")).toEqual({ kind: "stop" });
    expect(parseTeamCommand("late 10")).toEqual({ kind: "late", minutes: 10 });
    expect(parseTeamCommand("Late 15 min")).toEqual({ kind: "late", minutes: 15 });
    expect(parseTeamCommand("retard 5 minutes")).toEqual({ kind: "late", minutes: 5 });
    expect(parseTeamCommand("देर 10 मिनट")).toEqual({ kind: "late", minutes: 10 });
    expect(parseTeamCommand("late")).toEqual({ kind: "late", minutes: null });
    // Anything else is an ordinary message.
    for (const t of ["Hi", "today at 5?", "I'm done for the day", "late again", "", null, undefined, "x".repeat(41)]) expect(parseTeamCommand(t)).toBeNull();
  });

  it("joins a schedule into one line within Meta's limits", () => {
    expect(scheduleLine(["10:00 Cut (Ann)", "11:00 Colour (Ben)"])).toBe("10:00 Cut (Ann) · 11:00 Colour (Ben)");
    expect(scheduleLine(["10:00 Cut\n(Ann)\t"])).toBe("10:00 Cut (Ann)");
    expect(scheduleLine(["a".repeat(10), "b".repeat(10), "c".repeat(10)], 25)).toBe(`${"a".repeat(10)} · ${"b".repeat(10)} · +1`);
    expect(scheduleLine(["a".repeat(30)], 25)).toBe(`${"a".repeat(24)}…`);
    expect(scheduleLine([])).toBe("");
  });

  it("has every answer in the six languages, with no words left over", () => {
    const vars = { name: "Asha", salon: "Glow", client: "Ann", minutes: "10", time: "10:00", service: "Cut", day: "Today", date: "Tuesday 8 December", count: "3" };
    const keys = Object.keys(TEAM_BOT_REPLIES.en).sort();
    for (const l of MESSAGE_LOCALES) {
      expect(Object.keys(TEAM_BOT_REPLIES[l]).sort()).toEqual(keys);
      for (const k of keys) {
        const text = renderTemplate(TEAM_BOT_REPLIES[l][k as keyof (typeof TEAM_BOT_REPLIES)["en"]], vars);
        expect(text.trim()).not.toBe("");
        expect(text).not.toContain("{{");
      }
    }
  });
});
