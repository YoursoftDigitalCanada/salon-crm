import { conversationUpdateSchema, inboxReplySchema, keywordOf } from "../src/inbox";

describe("inbox", () => {
  it("reads a whole message as STOP or START: case, spaces, punctuation and accents aside", () => {
    for (const t of ["STOP", "stop", " Stop. ", "STOP!", "unsubscribe", "Arrêt", "stop all"]) expect([t, keywordOf(t)]).toEqual([t, "stop"]);
    // Twilio's QUIT is STOP on a text message only (Phase 17 review item 3); on a chat channel it's just a message.
    expect([keywordOf("QUIT", "sms"), keywordOf("QUIT", "whatsapp")]).toEqual(["stop", null]);
    for (const t of ["START", "start", "Unstop"]) expect([t, keywordOf(t)]).toEqual([t, "start"]);
    // A word inside a sentence, YES (a booking confirmation), and nothing at all are just messages.
    for (const t of ["please stop", "don't stop the reminders", "YES", "", "🛑"]) expect([t, keywordOf(t)]).toEqual([t, null]);
  });

  it("Phase 17: only clear opt-out words on WhatsApp, Telegram and Viber; Twilio's CANCEL/END/QUIT on texts only; French words; NFKC", () => {
    for (const ch of ["whatsapp", "telegram", "viber"] as const) {
      for (const t of ["STOP", "STOPALL", "UNSUBSCRIBE", "ARRÊT", "arret", "Arrêter", "ARRETER", "DÉSABONNER", "desabonner"]) expect([ch, t, keywordOf(t, ch)]).toEqual([ch, t, "stop"]);
      for (const t of ["Cancel", "CANCEL", "end", "Quit"]) expect([ch, t, keywordOf(t, ch)]).toEqual([ch, t, null]);
      for (const t of ["START", "unstop", "RECOMMENCER", "recommencer"]) expect([ch, t, keywordOf(t, ch)]).toEqual([ch, t, "start"]);
    }
    for (const t of ["CANCEL", "End", "quit", "STOP", "Désabonner"]) expect([t, keywordOf(t, "sms")]).toEqual([t, "stop"]);
    // Full-width and other compatibility forms read as the plain letters.
    expect([keywordOf("ＳＴＯＰ"), keywordOf("ｓｔｏｐ", "whatsapp"), keywordOf("ＡＲＲÊＴ")]).toEqual(["stop", "stop", "stop"]);
    expect(keywordOf("Arrêt svp")).toBeNull();
  });

  it("a change is one thing at a time; a reply has words and a limit", () => {
    expect(conversationUpdateSchema.safeParse({ status: "closed" }).success).toBe(true);
    expect(conversationUpdateSchema.safeParse({ assigneeUserId: null }).success).toBe(true);
    expect(conversationUpdateSchema.safeParse({}).success).toBe(false);
    expect(conversationUpdateSchema.safeParse({ status: "closed", clientId: null }).success).toBe(false);
    expect(conversationUpdateSchema.safeParse({ status: "snoozed" }).success).toBe(false);
    expect(inboxReplySchema.safeParse({ body: "  " }).success).toBe(false);
    expect(inboxReplySchema.safeParse({ body: "x".repeat(1601) }).success).toBe(false);
  });
  it('Telegram\'s "/start" (opening a bot, with or without a code) is not START; a typed "start" still is', () => {
    expect(["/start", "/start own_ABCDEFGH", "/START", "/start@salon_bot"].map((t) => keywordOf(t, "telegram"))).toEqual([null, null, null, null]);
    expect([keywordOf("start", "telegram"), keywordOf("Start!", "telegram")]).toEqual(["start", "start"]);
  });
});
