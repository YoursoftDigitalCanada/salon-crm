// Phase 10 message templates (PLAN.md §2I "templates per event/channel/locale", review log #42): every event has a
// default text in each language; a salon writes its own for one event, channel and language (only the event's words,
// a subject for email), previews it with sample words, and goes back to the default. Owners and managers only.
import { withTenant } from "@salon/db";
import { TemplatesService } from "../src/modules/messaging/templates.service";
import { call, type Harness, joinAs, openHarness, register as signUp } from "./support";

let h: Harness;
let templates: TemplatesService;
beforeAll(async () => {
  h = await openHarness();
  templates = h.app.get(TemplatesService);
});
afterAll(() => h.close());

async function register() {
  const o = await signUp(h);
  const r = await h.owner.query("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]);
  return { ...o, tenantId: r.rows[0].tenant_id as string };
}
type Row = { event: string; subject: string; body: string; custom: boolean; words: string[]; audience: string; marketing: boolean };
const list = async (token: string, q = "channel=sms&locale=en") => (await call(h, "GET", `/messaging/templates?${q}`, { token })).body.data as Row[];

describe("message templates", () => {
  it("lists the twelve events and the rebooking reminder with their defaults in the language asked", async () => {
    const o = await register();
    const en = await list(o.token);
    expect(en.map((r) => r.event)).toEqual([
      "booking_confirmed",
      "booking_rescheduled",
      "booking_cancelled",
      "reminder_24h",
      "reminder_1h",
      "thank_you",
      "review_request",
      "reactivation",
      "birthday",
      "rebook_due",
      "package_expiring",
      "membership_ending",
      "waitlist_offer",
      "running_late",
      "call_link",
      "missed_call",
      "call_voicemail",
      "call_follow_up",
      "payment_receipt",
      "new_booking",
      "low_stock",
      "daily_summary",
      "staff_schedule",
    ]);
    const r24 = en.find((r) => r.event === "reminder_24h")!;
    expect(r24).toMatchObject({ custom: false, audience: "client", marketing: false, subject: "Reminder: {{service}} tomorrow at {{time}}" });
    expect(r24.words).toEqual(["first_name", "client_name", "salon", "service", "staff", "date", "time", "address"]);
    expect((await list(o.token, "channel=email&locale=fr")).find((r) => r.event === "reminder_24h")!.body).toMatch(/^Bonjour \{\{first_name\}\}, petit rappel/);
    expect((await call(h, "GET", "/messaging/templates?channel=whatsapp&locale=en", { token: o.token })).status).toBe(400);
    expect((await call(h, "GET", "/messaging/templates?channel=sms&locale=de", { token: o.token })).status).toBe(400);
  });

  it("saves a salon's own text for one channel and language, previews it, and resets to the default", async () => {
    const o = await register();
    const body = "Hi {{first_name}}! {{service}} tomorrow at {{time}} with {{staff}}. Reply to change it. – {{salon}}";
    const saved = await call(h, "PUT", "/messaging/templates/reminder_24h", { token: o.token, body: { channel: "sms", locale: "en", body } });
    expect(saved.status).toBe(200);
    expect(saved.body.data.find((r: Row) => r.event === "reminder_24h")).toMatchObject({ custom: true, body });
    // Only that channel and language changed.
    expect((await list(o.token, "channel=email&locale=en")).find((r) => r.event === "reminder_24h")!.custom).toBe(false);
    expect((await list(o.token, "channel=sms&locale=fr")).find((r) => r.event === "reminder_24h")!.custom).toBe(false);
    // Saving again changes the same one.
    await call(h, "PUT", "/messaging/templates/reminder_24h", { token: o.token, body: { channel: "sms", locale: "en", body: `${body} See you!` } });
    const rows = await h.owner.query("SELECT count(*)::int AS n FROM message_templates WHERE tenant_id = $1 AND deleted_at IS NULL", [o.tenantId]);
    expect(rows.rows[0].n).toBe(1);

    // What the events will send: the salon's text, filled in.
    const out = await withTenant(h.prisma, o.tenantId, (tx) => templates.compose(tx, o.tenantId, "reminder_24h", "sms", "en", { first_name: "Maya", service: "Cut", time: "10:00", staff: "Alex", salon: "Studio" }));
    expect(out).toMatchObject({ custom: true, body: "Hi Maya! Cut tomorrow at 10:00 with Alex. Reply to change it. – Studio See you!" });
    const viaEmail = await withTenant(h.prisma, o.tenantId, (tx) => templates.compose(tx, o.tenantId, "reminder_24h", "email", "fr", { first_name: "Maya", service: "Coupe", time: "10 h", staff: "Alex", salon: "Studio" }));
    expect(viaEmail).toEqual({ custom: false, subject: "Rappel : Coupe demain à 10 h", body: "Bonjour Maya, petit rappel de votre rendez-vous demain chez Studio : Coupe avec Alex à 10 h. Au plaisir de vous voir !" });

    // The preview fills the words with samples: the salon's name, tomorrow at 10:00.
    const pv = await call(h, "POST", "/messaging/templates/reminder_24h/preview", { token: o.token, body: { channel: "email", locale: "en", subject: "See you, {{first_name}}", body: "{{service}} at {{time}}, {{salon}}" } });
    expect(pv.status).toBe(200);
    expect(pv.body.subject).toBe("See you, Maya");
    expect(pv.body.body).toMatch(/^Haircut at 10:00\s?a\.?m\.?, .+$/i);

    const reset = await call(h, "DELETE", "/messaging/templates/reminder_24h?channel=sms&locale=en", { token: o.token });
    expect(reset.body.data.find((r: Row) => r.event === "reminder_24h")!.custom).toBe(false);
    const audit = await h.owner.query("SELECT action FROM audit_logs WHERE tenant_id = $1 AND entity = 'message_template' ORDER BY created_at", [o.tenantId]);
    expect(audit.rows.map((r) => r.action)).toEqual(["template.save", "template.save", "template.reset"]);
  });

  it("refuses words the event doesn't have, broken braces, an email without a subject, and unknown events", async () => {
    const o = await register();
    const put = (event: string, body: Record<string, unknown>) => call(h, "PUT", `/messaging/templates/${event}`, { token: o.token, body: { channel: "sms", locale: "en", ...body } });
    const bad = await put("birthday", { body: "Happy birthday {{first_name}}, see you on {{date}} at {{time}}" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields.body).toEqual(["These aren't words this message can use: date, time"]);
    expect((await put("birthday", { body: "Hi {{First Name}}" })).body.error.fields.body).toEqual(["This isn't a word this message can use: {{First Name}}"]);
    expect((await put("birthday", { body: "   " })).body.error.fields.body).toEqual(["Write the message"]);
    expect((await put("birthday", { body: "x".repeat(1601) })).status).toBe(400);
    expect((await put("birthday", { channel: "email", body: "Hi {{first_name}}" })).body.error.fields.subject).toEqual(["Write the subject"]);
    expect((await put("birthday", { channel: "email", subject: "{{date}}", body: "Hi" })).body.error.fields.subject).toEqual(["This isn't a word this message can use: date"]);
    expect((await put("nope", { body: "Hi" })).status).toBe(404);
    expect((await list(o.token)).every((r) => !r.custom)).toBe(true);
  });

  it("owners and managers, not the front desk; each salon its own", async () => {
    const o = await register();
    const manager = await joinAs(h, o.token, "manager");
    const desk = await joinAs(h, o.token, "receptionist");
    expect((await call(h, "PUT", "/messaging/templates/thank_you", { token: manager.token, body: { channel: "sms", locale: "en", body: "Thanks {{first_name}}!" } })).status).toBe(200);
    expect((await call(h, "GET", "/messaging/templates?channel=sms&locale=en", { token: desk.token })).status).toBe(403);
    expect((await call(h, "PUT", "/messaging/templates/thank_you", { token: desk.token, body: { channel: "sms", locale: "en", body: "x" } })).status).toBe(403);
    const other = await register();
    expect((await list(other.token)).find((r) => r.event === "thank_you")!.custom).toBe(false);
    const out = await withTenant(h.prisma, other.tenantId, (tx) => templates.compose(tx, other.tenantId, "thank_you", "sms", "en", { first_name: "A", salon: "B" }));
    expect(out.body).toBe("Hi A, thank you for choosing B. We hope to see you again!");
    expect((await call(h, "GET", "/messaging/templates?channel=sms&locale=en")).status).toBe(401);
  });
});
