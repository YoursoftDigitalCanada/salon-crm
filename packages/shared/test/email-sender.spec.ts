import { emailSenderSchema, templateSaveSchema } from "../src/channels";
import { campaignSaveSchema } from "../src/campaigns";

const smtp = { provider: "smtp", host: "smtp.example.com", port: 587, security: "starttls", user: "me", password: "pw", fromName: "Studio Nova", fromEmail: "Hello@Nova-Salon.com" };
const issues = (v: unknown) => {
  const p = emailSenderSchema.safeParse(v);
  return p.success ? [] : [...new Set(p.error.issues.map((i) => i.path.join(".")))];
};

describe("a salon's email sender (Phase 18B)", () => {
  it("SMTP: the address is kept lower-case; the port may come from a form as text; Reply-To may be left empty", () => {
    const p = emailSenderSchema.parse({ ...smtp, port: "465", security: "tls", replyTo: "" });
    expect(p).toMatchObject({ port: 465, fromEmail: "hello@nova-salon.com" });
    expect(p.provider === "smtp" && p.host).toBe("smtp.example.com");
    expect("replyTo" in p ? p.replyTo : undefined).toBeUndefined();
  });
  it("refuses servers that aren't public names, other ports, and plain-text connections", () => {
    for (const host of ["localhost", "127.0.0.1", "10.0.0.1", "[::1]", "smtp", "mail.corp", "mail.office.local", "x.internal", "smtp.example.com:25", "smtp example.com"]) expect([host, issues({ ...smtp, host })]).toEqual([host, ["host"]]);
    for (const port of [0, 22, 80, 443, 3306, 6379, 65536, 1.5, "abc"]) expect([port, issues({ ...smtp, port })]).toEqual([port, ["port"]]);
    expect(issues({ ...smtp, security: "none" })).toEqual(["security"]);
  });
  it("refuses line breaks and header characters in anything that becomes a header", () => {
    expect(issues({ ...smtp, fromName: "Nova\r\nBcc: x@example.com" })).toEqual(["fromName"]);
    expect(issues({ ...smtp, fromName: "Nova\nX" })).toEqual(["fromName"]);
    expect(issues({ ...smtp, fromName: 'Nova "Spa"' })).toEqual(["fromName"]);
    expect(issues({ ...smtp, fromName: "Nova <x@example.com>" })).toEqual(["fromName"]);
    expect(issues({ ...smtp, fromEmail: "a@example.com\r\nBcc: x@example.com" })).toEqual(["fromEmail"]);
    expect(issues({ ...smtp, replyTo: "a@example.com\nBcc: x@example.com" })).toEqual(["replyTo"]);
    expect(issues({ ...smtp, user: "me\r\nRSET" })).toEqual(["user"]);
    expect(issues({ ...smtp, password: "pw\r\nQUIT" })).toEqual(["password"]);
    expect(issues({ ...smtp, fromEmail: "me@localhost" })).toEqual(["fromEmail"]);
    expect(issues({ ...smtp, fromName: "Salon Café & Spa — Montréal" })).toEqual([]);
  });
  it("Resend: a key starting re_, nothing of SMTP needed", () => {
    expect(issues({ provider: "resend", apiKey: "re_123456789_abc", fromName: "Nova", fromEmail: "hi@nova.com" })).toEqual([]);
    expect(issues({ provider: "resend", apiKey: "sk_live_123", fromName: "Nova", fromEmail: "hi@nova.com" })).toEqual(["apiKey"]);
    expect(issues({ provider: "mailgun", apiKey: "re_123456789_abc", fromName: "Nova", fromEmail: "hi@nova.com" })).toEqual(["provider"]);
  });
  it("email subjects (templates and campaigns) can't carry a line break", () => {
    expect(templateSaveSchema.safeParse({ channel: "email", locale: "en", subject: "Hi\r\nBcc: x@example.com", body: "x" }).success).toBe(false);
    expect(templateSaveSchema.safeParse({ channel: "email", locale: "en", subject: "Hi {{first_name}}", body: "x" }).success).toBe(true);
    const c = campaignSaveSchema.safeParse({ name: "Promo", channel: "email", subject: "Hi\nBcc: x@example.com", body: "Hello" });
    expect(c.success ? [] : c.error.issues.map((i) => i.path.join("."))).toContain("subject");
  });
});
