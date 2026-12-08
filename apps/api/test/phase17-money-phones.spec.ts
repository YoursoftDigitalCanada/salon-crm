// Phase 17, owner's decisions 4 and 5 (Dev C follow-up): money in French messages for a CAD salon is written as in
// Quebec ("45,00 $", fr-CA), English stays "CA$45.00"; a client's phone typed the local way is read in the salon's
// country (a Canadian salon's "(506) 234-5678" → +15062345678), and a number that can't be read is refused with an
// example from the salon's own country, not an Indian one.
import { phoneExample } from "@salon/shared";
import { emailMoney } from "../src/modules/mail/templates";
import { call, type Harness, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const NBSP = " ";

describe("money in the message's language", () => {
  it("French for a CAD salon reads '45,00 $' (no-break spaces); every other case is unchanged", () => {
    expect(emailMoney("45", "CAD", "fr")).toBe(`45,00${NBSP}$`);
    expect(emailMoney(1234.5, "CAD", "fr-CA")).toBe(`1${NBSP}234,50${NBSP}$`);
    expect(emailMoney("45", "CAD", "en")).toBe("CA$45.00");
    expect(emailMoney("45", "CAD")).toBe("CA$45.00");
    expect(emailMoney("45", "CAD", "hi")).toBe("CA$45.00");
    expect(emailMoney("45", "USD", "fr")).toBe("$45.00");
    expect(emailMoney("500", "INR", "fr")).toBe("₹500.00");
    expect(emailMoney("500", "INR", "en")).toBe("₹500.00");
  });
});

describe("a client's phone typed the local way", () => {
  it("a Canadian salon reads national numbers as +1, on create and on edit; E.164 is kept as it is", async () => {
    const o = await register(h, { timezone: "America/Toronto" });
    const a = await call(h, "POST", "/clients", { token: o.token, body: { firstName: "Chloé", phone: "(506) 234-5678" } });
    expect(a.status).toBe(201);
    expect(a.body.phone).toBe("+15062345678");
    const edit = await call(h, "PATCH", `/clients/${a.body.id}`, { token: o.token, body: { phone: "506 234 5679" } });
    expect([edit.status, edit.body.phone]).toEqual([200, "+15062345679"]);
    const intl = await call(h, "POST", "/clients", { token: o.token, body: { firstName: "Priya", phone: "+919800000001" } });
    expect([intl.status, intl.body.phone]).toEqual([201, "+919800000001"]);
    // The same number typed another way is still the same client's.
    const again = await call(h, "POST", "/clients", { token: o.token, body: { firstName: "Other", phone: "1-506-234-5679" } });
    expect([again.status, again.body.error?.code]).toEqual([409, "PHONE_TAKEN"]);
  });

  it("a number that can't be read is refused on the field, with the salon's country's example", async () => {
    const ca = await register(h, { timezone: "America/Toronto" });
    const bad = await call(h, "POST", "/clients", { token: ca.token, body: { firstName: "A", phone: "999 999 9999" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields.phone).toEqual([`Enter a valid phone number, e.g. ${phoneExample("CA")}`]);
    expect(JSON.stringify(bad.body)).not.toContain("+91");
    const india = await register(h);
    const ok = await call(h, "POST", "/clients", { token: india.token, body: { firstName: "Ravi", phone: "81234 56789" } });
    expect([ok.status, ok.body.phone]).toEqual([201, "+918123456789"]);
    const wrong = await call(h, "POST", "/clients", { token: india.token, body: { firstName: "B", phone: "55555 5555" } });
    expect(wrong.body.error.fields.phone).toEqual([`Enter a valid phone number, e.g. ${phoneExample("IN")}`]);
    // Too short to be a number at all: still refused by the form's own check.
    expect((await call(h, "POST", "/clients", { token: ca.token, body: { firstName: "C", phone: "98765" } })).status).toBe(400);
  });

  it("the client import reads national numbers in the salon's country too", async () => {
    const { normalisePhone } = await import("../src/modules/clients/import-format");
    expect(normalisePhone("(506) 234-5678", "CA")).toBe("+15062345678");
    expect(normalisePhone("81234 56789", "IN")).toBe("+918123456789");
  });

  it("phone examples come from the salon's country", () => {
    expect(phoneExample("CA")).toBe("+1 506 234 5678");
    expect(phoneExample("IN")).toBe("+91 81234 56789");
    expect(phoneExample(null)).toBe("+1 506 234 5678");
  });
});
