import { conversationUpdateSchema, inboxReplySchema, keywordOf } from "../src/inbox";

describe("inbox", () => {
  it("reads a whole message as STOP or START: case, spaces, punctuation and accents aside", () => {
    for (const t of ["STOP", "stop", " Stop. ", "STOP!", "unsubscribe", "Arrêt", "QUIT", "stop all"]) expect([t, keywordOf(t)]).toEqual([t, "stop"]);
    for (const t of ["START", "start", "Unstop"]) expect([t, keywordOf(t)]).toEqual([t, "start"]);
    // A word inside a sentence, YES (a booking confirmation), and nothing at all are just messages.
    for (const t of ["please stop", "don't stop the reminders", "YES", "", "🛑"]) expect([t, keywordOf(t)]).toEqual([t, null]);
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
});
