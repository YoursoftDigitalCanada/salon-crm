import {
  parseWaRetailerId,
  WA_ORDER_REPLIES,
  waRetailerId,
  DEFAULT_TEMPLATES,
  MESSAGE_EVENT_KEYS,
  MESSAGE_LOCALES,
  parseWaButton,
  renderTemplate,
  toWaBody,
  WA_BUTTON_ACTIONS,
  WA_REMINDER_BUTTONS,
  WA_REPLIES,
  waButtonPayload,
  waCategory,
  waParams,
  waTemplateName,
  parseWaRating,
  WA_RATING_BUTTONS,
  WA_RATING_REPLIES,
  waButtonPayloads,
  waPayloadsFor,
  waRatingPayload,
  waTemplateButtons,
  parseWaWaitlist,
  WA_WAITLIST_BUTTONS,
  WA_WAITLIST_REPLIES,
  waWaitlistRef,
} from "../src";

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

  it("reminder buttons carry the appointment and come back as the same action", () => {
    const id = "5f0c7c1e-2b7a-4c55-9a51-0e7f5d1e9a10";
    for (const a of WA_BUTTON_ACTIONS) {
      const p = waButtonPayload(a, id);
      expect(p.length).toBeLessThanOrEqual(256);
      expect(parseWaButton(p)).toEqual({ action: a, appointmentId: id });
    }
    for (const bad of [null, "", "appt:confirm:not-a-uuid", `appt:delete:${id}`, `x${waButtonPayload("cancel", id)}`]) expect(parseWaButton(bad)).toBeNull();
  });

  it("fills every slot in order, with a dash for an empty value", () => {
    expect(waParams(["first_name", "address", "time"], { first_name: "Asha", address: " ", time: "10:00" })).toEqual(["Asha", "-", "10:00"]);
  });

  it("every reply, in every language, fills all its words", () => {
    const vars = { first_name: "Asha", date: "Friday 12 December", time: "10:00", salon: "Glow", phone: " (+1 416-555-0142)", link: "https://book.example/m" };
    for (const l of MESSAGE_LOCALES)
      for (const [k, text] of Object.entries(WA_REPLIES[l])) {
        const out = renderTemplate(text, vars);
        expect([l, k, /\{\{/.test(out)]).toEqual([l, k, false]);
      }
  });

  // Review log #64: the review request asks for 1–5 stars with buttons.
  it("rating buttons follow Meta's limits, best first, and come back as the stars and the visit", () => {
    for (const b of Object.values(WA_RATING_BUTTONS)) {
      expect(b.every((x) => x.length >= 1 && x.length <= 25)).toBe(true);
      expect(new Set(b).size).toBe(5);
    }
    expect(waCategory("review_request")).toBe("UTILITY");
    expect(waTemplateButtons("review_request", "fr")).toEqual(WA_RATING_BUTTONS.fr);
    expect(waTemplateButtons("reminder_1h", "en")).toEqual(WA_REMINDER_BUTTONS.en);
    expect(waTemplateButtons("thank_you", "en")).toEqual([]);
    const id = "5f0c7c1e-2b7a-4c55-9a51-0e7f5d1e9a10";
    expect(waButtonPayloads("review_request", id).map(parseWaRating)).toEqual([5, 4, 3, 2, 1].map((rating) => ({ rating, appointmentId: id })));
    expect(waButtonPayloads("reminder_24h", id)).toEqual(WA_BUTTON_ACTIONS.map((a) => waButtonPayload(a, id)));
    for (const bad of [null, `rate:6:${id}`, `rate:0:${id}`, "rate:5:nope", waButtonPayload("confirm", id)]) expect(parseWaRating(bad)).toBeNull();
    expect(parseWaButton(waRatingPayload(5, id))).toBeNull();
    // A template approved before the buttons (or edited at Meta) gets no payloads rather than the wrong ones.
    expect(waPayloadsFor("review_request", id, 5)).toHaveLength(5);
    expect(waPayloadsFor("review_request", id, 0)).toEqual([]);
    expect(waPayloadsFor("reminder_1h", id, 5)).toEqual([]);
  });

  it("every rating reply, in every language, fills all its words", () => {
    const vars = { first_name: "Asha", salon: "Glow", link: "https://g.page/glow" };
    for (const l of MESSAGE_LOCALES)
      for (const [k, text] of Object.entries(WA_RATING_REPLIES[l])) expect([l, k, /\{\{/.test(renderTemplate(text, vars))]).toEqual([l, k, false]);
  });

  it("a waitlist offer (review log #68): Book it / No thanks, each answer naming the entry and the time it offered", () => {
    const id = "5b1f6c2e-8f3a-4c1d-9e2b-7a6d5c4b3a21";
    const start = Date.parse("2027-06-15T06:30:00Z");
    for (const l of MESSAGE_LOCALES) {
      expect(waTemplateButtons("waitlist_offer", l)).toEqual(WA_WAITLIST_BUTTONS[l]);
      for (const b of WA_WAITLIST_BUTTONS[l]) expect(b.length).toBeLessThanOrEqual(25);
    }
    const payloads = waPayloadsFor("waitlist_offer", waWaitlistRef(id, start), 2);
    expect(payloads.map(parseWaWaitlist)).toEqual([
      { yes: true, waitlistId: id, startsAt: start },
      { yes: false, waitlistId: id, startsAt: start },
    ]);
    expect(waPayloadsFor("waitlist_offer", waWaitlistRef(id, start), 3)).toEqual([]);
    for (const bad of [null, `wl:maybe:${id}:abc`, "wl:yes:nope:abc", `rate:5:${id}`]) expect(parseWaWaitlist(bad)).toBeNull();
    expect(parseWaRating(payloads[0])).toBeNull();
    const vars = { first_name: "Asha", salon: "Glow", staff: "Bela", date: "Tuesday 15 June", time: "12:00" };
    for (const l of MESSAGE_LOCALES)
      for (const [k, text] of Object.entries(WA_WAITLIST_REPLIES[l])) expect([l, k, /\{\{/.test(renderTemplate(text, vars))]).toEqual([l, k, false]);
  });
});

describe("WhatsApp catalog orders (review log #72)", () => {
  it("has every answer in every language, with the same blanks", () => {
    const keys = Object.keys(WA_ORDER_REPLIES.en) as Array<keyof typeof WA_ORDER_REPLIES.en>;
    const blanks = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
    for (const l of MESSAGE_LOCALES) for (const k of keys) expect(blanks(WA_ORDER_REPLIES[l][k])).toEqual(blanks(WA_ORDER_REPLIES.en[k]));
  });

  it("names catalog items by what they are", () => {
    const id = "3f2b6c1e-8a7d-4e2f-9b1c-0d4e5f6a7b8c";
    expect(waRetailerId("product", id)).toBe(`p_${id}`);
    expect(waRetailerId("service", id)).toBe(`s_${id}`);
    expect(parseWaRetailerId(`p_${id}`)).toEqual({ kind: "product", id });
    expect(parseWaRetailerId(`S_${id.toUpperCase()}`)).toBeNull();
    expect(parseWaRetailerId(`s_${id.toUpperCase()}`)).toEqual({ kind: "service", id });
    expect(parseWaRetailerId("di9ozbzfi4")).toBeNull();
    expect(parseWaRetailerId(`p_${id}x`)).toBeNull();
  });
});
