import { isGreeting, MESSAGE_LOCALES, parseWaMenu, WA_BOT, WA_MENU_ITEMS, waMenuId } from "../src";

describe("WhatsApp menu and booking Flow texts", () => {
  it("knows a greeting on its own, in the six languages, and nothing longer", () => {
    for (const t of ["Hi", "hi!", "Hello", "HEY", "Bonjour", "hola", "Olá", "Ciao", "नमस्ते", "Namaste 🙏", "menu"]) expect(isGreeting(t)).toBe(true);
    for (const t of ["Hi, can I book for 5?", "START", "stop", "", null, "high"]) expect(isGreeting(t)).toBe(false);
  });

  it("reads menu rows back and nothing else", () => {
    for (const i of WA_MENU_ITEMS) expect(parseWaMenu(waMenuId(i))).toBe(i);
    expect(parseWaMenu("menu:other")).toBeNull();
    expect(parseWaMenu("appt:confirm:x")).toBeNull();
  });

  it("keeps every text within Meta's limits in every language, even with a 40-character salon name", () => {
    const salon = "x".repeat(40);
    for (const l of MESSAGE_LOCALES) {
      const t = WA_BOT[l];
      expect(t.menu.button.length).toBeLessThanOrEqual(20);
      for (const r of Object.values(t.menu.rows)) {
        expect(r.title.length).toBeLessThanOrEqual(24);
        expect(r.description.length).toBeLessThanOrEqual(72);
      }
      expect(t.flow.cta.length).toBeLessThanOrEqual(30);
      for (const label of [t.screens.next, t.screens.book]) expect(label.length).toBeLessThanOrEqual(35);
      for (const label of [t.screens.staff, t.screens.time]) expect(label.length).toBeLessThanOrEqual(20);
      expect(t.screens.date.length).toBeLessThanOrEqual(40);
      expect(t.screens.anyone.length).toBeLessThanOrEqual(30);
      expect(t.screens.servicesLabel.length).toBeLessThanOrEqual(30);
      expect(t.screens.optIn.replace("{{salon}}", salon).length).toBeLessThanOrEqual(120);
      expect(t.screens.taken.length).toBeLessThanOrEqual(80);
    }
  });
});
