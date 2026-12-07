// Phase 11 "template manager + Meta sync" (PLAN.md review log #55). Each message event gets one WhatsApp template per
// language, in the salon's own words: {{word}} becomes Meta's {{1}}, {{2}}… with an example for each; reminders carry
// Confirm / Reschedule / Cancel quick replies. With CHANNELS_MODE=fake the stand-in plays the Graph API, and
// POST /dev/whatsapp/template-review plays Meta's review (its signed webhook through the real path).
import { call, type Harness, joinAs, openHarness, register as signUp } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

type Signup = { code: string; wabaId: string; phoneNumberId: string };
type Calls = { data: { provider: string; method: string; account: string; body: Record<string, unknown> }[] };
type Row = { event: string; status: string | null; name: string | null; body: string; buttons: string[]; rejectedReason: string | null };
type List = { connected: boolean; language: string; data: Row[]; other: { name: string; status: string; body: string; category: string }[] };

async function connected() {
  const o = await signUp(h);
  const s = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as Signup;
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: o.token, body: { code: s.code, wabaId: s.wabaId, phoneNumberId: s.phoneNumberId } })).status).toBe(200);
  const r = await h.owner.query("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]);
  return { ...o, ...s, tenantId: r.rows[0].tenant_id as string };
}
const sent = async (account: string) => ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${account}`)).body as Calls).data;
const list = async (token: string, locale = "en") => (await call(h, "GET", `/whatsapp/templates?locale=${locale}`, { token })).body as List;
const one = (l: List, event: string) => l.data.find((r) => r.event === event)!;
const metaId = async (tenantId: string, event: string, language = "en") =>
  (await h.owner.query("SELECT meta_template_id FROM wa_templates WHERE tenant_id = $1 AND event_key = $2 AND language = $3 AND deleted_at IS NULL", [tenantId, event, language])).rows[0]
    ?.meta_template_id as string;
const review = (wabaId: string, templateId: string, event: string, reason?: string) =>
  call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId, templateId, event, ...(reason ? { reason } : {}) } });

describe("WhatsApp templates", () => {
  it("submits a reminder as Meta's template, follows the review, and sends edits back for review", async () => {
    const o = await connected();
    const before = await list(o.token);
    expect(before).toMatchObject({ connected: true, language: "en", other: [] });
    expect(one(before, "reminder_24h")).toMatchObject({ status: null, name: null, buttons: ["Confirm", "Reschedule", "Cancel"] });
    expect(one(before, "thank_you").buttons).toEqual([]);

    // Not sent yet: the default text goes to Meta, as a utility template with positional slots and examples.
    const sub = await call(h, "POST", "/whatsapp/templates/reminder_24h/submit?locale=en", { token: o.token });
    expect(sub.status).toBe(200);
    expect(one(sub.body as List, "reminder_24h")).toMatchObject({ status: "pending", name: "reminder_24h_v1" });
    const call1 = (await sent(o.wabaId)).find((c) => c.method === "message_templates")!;
    expect(call1.body).toMatchObject({ name: "reminder_24h_v1", language: "en", category: "UTILITY", parameter_format: "positional" });
    const comps = call1.body.components as Array<Record<string, unknown>>;
    expect(comps[0]).toMatchObject({
      type: "BODY",
      text: "Hi {{1}}, just a friendly reminder about your appointment tomorrow at {{2}}: {{3}} with {{4}} at {{5}}. We look forward to seeing you!",
    });
    expect(((comps[0]!.example as { body_text: string[][] }).body_text[0] ?? []).length).toBe(5);
    expect(comps[1]).toEqual({ type: "BUTTONS", buttons: ["Confirm", "Reschedule", "Cancel"].map((text) => ({ type: "QUICK_REPLY", text })) });
    // Twice: refused. In review: no edits.
    expect((await call(h, "POST", "/whatsapp/templates/reminder_24h/submit?locale=en", { token: o.token })).body.error).toMatchObject({ code: "WA_TEMPLATE_SUBMITTED" });
    const busy = await call(h, "PUT", "/whatsapp/templates/reminder_24h", { token: o.token, body: { locale: "en", body: "Hi {{first_name}}, see you tomorrow!" } });
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe("WA_TEMPLATE_IN_REVIEW");

    // Meta rejects it (its webhook, signed): the reason is shown.
    const id = await metaId(o.tenantId, "reminder_24h");
    expect((await review(o.wabaId, id, "REJECTED", "INVALID_FORMAT")).body).toEqual({ updated: 1 });
    expect(one(await list(o.token), "reminder_24h")).toMatchObject({ status: "rejected", rejectedReason: "INVALID_FORMAT" });

    // Edited after a rejection: goes back to Meta (same template) for review.
    const ed = await call(h, "PUT", "/whatsapp/templates/reminder_24h", { token: o.token, body: { locale: "en", body: "Hi {{first_name}}, see you tomorrow at {{time}}!" } });
    expect(ed.status).toBe(200);
    expect(one(ed.body as List, "reminder_24h")).toMatchObject({ status: "pending", rejectedReason: null, body: "Hi {{first_name}}, see you tomorrow at {{time}}!" });
    const edit = (await sent(id)).find((c) => c.method === "edit_template")!;
    expect((edit.body.components as Array<{ text?: string }>)[0]!.text).toBe("Hi {{1}}, see you tomorrow at {{2}}!");
    await review(o.wabaId, id, "APPROVED");
    expect(one(await list(o.token), "reminder_24h").status).toBe("approved");
    await review(o.wabaId, id, "PAUSED");
    expect(one(await list(o.token), "reminder_24h").status).toBe("paused");

    const audit = await h.owner.query("SELECT action FROM audit_logs WHERE tenant_id = $1 AND entity = 'wa_template' ORDER BY created_at", [o.tenantId]);
    expect(audit.rows.map((r) => r.action)).toEqual(["whatsapp.template.submit", "whatsapp.template.save"]);
  });

  it("keeps drafts, checks the words, deletes at Meta and never reuses a name", async () => {
    const o = await connected();
    // Meta's rules, checked before anything is sent.
    for (const [body, why] of [
      ["{{first_name}}, see you soon", /starts or ends/],
      ["Hi {{first_name}} {{service}} tomorrow", /side by side/],
      ["Hi {{nickname}}", /nickname/],
    ] as const) {
      const r = await call(h, "PUT", "/whatsapp/templates/thank_you", { token: o.token, body: { locale: "en", body } });
      expect(r.status).toBe(400);
      expect(r.body.error.message).toMatch(why);
    }
    expect((await call(h, "PUT", "/whatsapp/templates/no_such_event", { token: o.token, body: { locale: "en", body: "Hi" } })).status).toBe(404);

    // A draft stays here until it is submitted; then it is what goes to Meta.
    const d = await call(h, "PUT", "/whatsapp/templates/thank_you", { token: o.token, body: { locale: "fr", body: "Merci {{first_name}} pour votre visite chez {{salon}} !" } });
    expect(one(d.body as List, "thank_you")).toMatchObject({ status: "draft", name: "thank_you_v1" });
    expect((await sent(o.wabaId)).filter((x) => x.method === "message_templates")).toEqual([]);
    await call(h, "POST", "/whatsapp/templates/thank_you/submit?locale=fr", { token: o.token });
    const c = (await sent(o.wabaId)).find((x) => x.method === "message_templates")!;
    expect(c.body).toMatchObject({ name: "thank_you_v1", language: "fr" });
    expect((c.body.components as Array<{ text?: string }>)[0]!.text).toBe("Merci {{1}} pour votre visite chez {{2}} !");
    // Portuguese is Meta's pt_BR; a marketing message is a marketing template.
    await call(h, "POST", "/whatsapp/templates/birthday/submit?locale=pt", { token: o.token });
    expect((await sent(o.wabaId)).find((x) => x.body.name === "birthday_v1")!.body).toMatchObject({ language: "pt_BR", category: "MARKETING" });
    expect((await list(o.token, "pt")).language).toBe("pt_BR");

    // Deleted at Meta and here; submitted again under a new name (Meta keeps a deleted name for 30 days).
    const id = await metaId(o.tenantId, "thank_you", "fr");
    expect((await call(h, "DELETE", "/whatsapp/templates/thank_you?locale=fr", { token: o.token })).status).toBe(200);
    expect((await sent(o.wabaId)).find((x) => x.method === "delete_template")!.body).toEqual({ hsm_id: id, name: "thank_you_v1" });
    expect(one(await list(o.token, "fr"), "thank_you").status).toBeNull();
    expect((await call(h, "DELETE", "/whatsapp/templates/thank_you?locale=fr", { token: o.token })).status).toBe(404);
    const again = await call(h, "POST", "/whatsapp/templates/thank_you/submit?locale=fr", { token: o.token });
    expect(one(again.body as List, "thank_you").name).toBe("thank_you_v2");
  });

  it("Check with Meta: takes Meta's status, lists templates made elsewhere, drops ones Meta no longer has", async () => {
    const o = await connected();
    await call(h, "POST", "/whatsapp/templates/booking_confirmed/submit?locale=en", { token: o.token });
    await call(h, "POST", "/whatsapp/templates/booking_cancelled/submit?locale=en", { token: o.token });
    const box = `dev:wa:signup:templates:${o.wabaId}`;
    const confirmed = await metaId(o.tenantId, "booking_confirmed");
    const cancelled = await metaId(o.tenantId, "booking_cancelled");
    // At Meta (no webhook reached us): one approved, one deleted in WhatsApp Manager, one made there.
    const t = JSON.parse((await h.redis.hget(box, confirmed))!) as Record<string, unknown>;
    await h.redis.hset(box, confirmed, JSON.stringify({ ...t, status: "APPROVED" }));
    await h.redis.hdel(box, cancelled);
    await h.redis.hset(box, "1234567890123", JSON.stringify({ id: "1234567890123", name: "summer_offer", language: "en", category: "MARKETING", status: "APPROVED", components: [{ type: "BODY", text: "Summer offer: 20% off colour this week." }] }));

    const r = await call(h, "POST", "/whatsapp/templates/sync?locale=en", { token: o.token });
    expect(r.status).toBe(200);
    expect(r.body.changed).toBe(3);
    const l = r.body as List;
    expect(one(l, "booking_confirmed").status).toBe("approved");
    expect(one(l, "booking_cancelled").status).toBeNull();
    expect(l.other).toEqual([{ name: "summer_offer", category: "marketing", status: "approved", body: "Summer offer: 20% off colour this week.", rejectedReason: null }]);
    // Nothing new: nothing changes.
    expect((await call(h, "POST", "/whatsapp/templates/sync?locale=en", { token: o.token })).body.changed).toBe(0);
  });

  it("needs a connected number, workflows.manage and the notifications module; another salon's templates stay apart", async () => {
    const o = await signUp(h);
    expect(await list(o.token)).toEqual({ connected: false, language: "en", data: [], other: [] });
    expect((await call(h, "POST", "/whatsapp/templates/thank_you/submit?locale=en", { token: o.token })).body.error).toMatchObject({ code: "WA_NOT_CONNECTED" });
    expect((await call(h, "GET", "/whatsapp/templates?locale=xx", { token: o.token })).status).toBe(400);
    expect((await call(h, "GET", "/whatsapp/templates?locale=en")).status).toBe(401);
    const desk = await joinAs(h, o.token, "receptionist");
    expect((await call(h, "GET", "/whatsapp/templates?locale=en", { token: desk.token })).status).toBe(403);

    const a = await connected();
    const b = await connected();
    await call(h, "POST", "/whatsapp/templates/thank_you/submit?locale=en", { token: a.token });
    expect(one(await list(b.token), "thank_you").status).toBeNull();
    // A review for one salon's account doesn't touch another's.
    expect((await review(b.wabaId, await metaId(a.tenantId, "thank_you"), "APPROVED")).status).toBe(404);
    expect(one(await list(a.token), "thank_you").status).toBe("pending");

    await h.owner.query("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, 'notifications') WHERE id = $1", [a.tenantId]);
    // Memberships (with the salon's modules) are cached for a minute: drop the cache so the change shows at once.
    for (const k of await h.redis.keys(`mc:${a.tenantId}:*`)) await h.redis.del(k);
    const off = await call(h, "GET", "/whatsapp/templates?locale=en", { token: a.token });
    expect([off.status, off.body.error.code]).toEqual([403, "MODULE_DISABLED"]);
  });
});
