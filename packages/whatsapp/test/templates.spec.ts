import type { Fetch } from "@salon/channels";
import { waCreateTemplate, waDeleteTemplate, waEditTemplate, waListTemplates, waParseWebhook, waTemplateComponents, waTemplateStatus } from "../src";

function fake(answers: Array<[number, unknown]>) {
  const calls: Array<{ url: string; init: Parameters<Fetch>[1] }> = [];
  const f: Fetch = async (url, init) => {
    calls.push({ url, init });
    const [status, body] = answers[Math.min(calls.length - 1, answers.length - 1)] ?? [500, {}];
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  const at = (i: number) => {
    const c = calls[i];
    if (!c) throw new Error(`no call ${i}`);
    return c;
  };
  return { f, calls, at };
}

describe("WhatsApp templates", () => {
  it("builds a body with positional examples and quick replies, as Meta's components guide shows", () => {
    expect(waTemplateComponents("Hi {{1}}, see you {{2}}.", ["Asha", "Friday"], ["Confirm", "Cancel"])).toEqual([
      { type: "BODY", text: "Hi {{1}}, see you {{2}}.", example: { body_text: [["Asha", "Friday"]] } },
      { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Confirm" }, { type: "QUICK_REPLY", text: "Cancel" }] },
    ]);
    expect(waTemplateComponents("Thanks for coming.", [])).toEqual([{ type: "BODY", text: "Thanks for coming." }]);
  });

  it("creates, edits, lists across pages and deletes", async () => {
    const { f, at } = fake([
      [200, { id: "572279198452421", status: "PENDING", category: "UTILITY" }],
      [200, { success: true }],
      [200, { data: [{ id: "1", name: "reminder_24h_v1", language: "en", status: "APPROVED", category: "UTILITY", components: [{ type: "BODY", text: "x" }] }, { id: 2 }], paging: { cursors: { after: "CUR" }, next: "https://graph.facebook.com/…" } }],
      [200, { data: [{ id: "3", name: "promo", language: "fr", status: "REJECTED", category: "MARKETING" }], paging: { cursors: { after: "END" } } }],
      [200, { success: true }],
    ]);
    const def = { name: "reminder_24h_v1", language: "en", category: "UTILITY" as const, components: waTemplateComponents("Hi {{1}}.", ["Asha"]) };
    await expect(waCreateTemplate(f, "EAAt", "102290129340398", def)).resolves.toEqual({ id: "572279198452421", status: "PENDING", category: "UTILITY" });
    expect(at(0).url).toBe("https://graph.facebook.com/v25.0/102290129340398/message_templates");
    expect(JSON.parse(at(0).init?.body ?? "")).toEqual({ ...def, parameter_format: "positional" });

    await waEditTemplate(f, "EAAt", "572279198452421", def.components);
    expect(at(1).url).toBe("https://graph.facebook.com/v25.0/572279198452421");
    expect(JSON.parse(at(1).init?.body ?? "")).toEqual({ components: def.components });

    const all = await waListTemplates(f, "EAAt", "102290129340398");
    expect(all.map((t) => [t.id, t.name, t.language, t.status, t.category])).toEqual([
      ["1", "reminder_24h_v1", "en", "APPROVED", "UTILITY"],
      ["3", "promo", "fr", "REJECTED", "MARKETING"],
    ]);
    expect(new URL(at(2).url).searchParams.get("after")).toBeNull();
    expect(new URL(at(3).url).searchParams.get("after")).toBe("CUR");
    expect(new URL(at(3).url).searchParams.get("fields")).toBe("id,name,language,status,category,components");

    await waDeleteTemplate(f, "EAAt", "102290129340398", { id: "1", name: "reminder_24h_v1" });
    expect(at(4).init?.method).toBe("DELETE");
    expect(Object.fromEntries(new URL(at(4).url).searchParams)).toEqual({ hsm_id: "1", name: "reminder_24h_v1" });
  });

  it("refuses a name Meta would refuse, before calling", async () => {
    const { f, calls } = fake([[200, {}]]);
    await expect(waCreateTemplate(f, "t", "w", { name: "Reminder 24h", language: "en", category: "UTILITY", components: [] })).rejects.toThrow("Not a WhatsApp template name");
    expect(calls).toHaveLength(0);
  });

  it("maps Meta's statuses and events to ours", () => {
    expect(["APPROVED", "REINSTATED", "UNPAUSE", "FLAGGED"].map(waTemplateStatus)).toEqual(["approved", "approved", "approved", "approved"]);
    expect(["PENDING", "IN_APPEAL", "REJECTED", "PAUSED", "DISABLED", "DELETED", "PENDING_DELETION", "LOCKED", "LIMIT_EXCEEDED"].map(waTemplateStatus)).toEqual([
      "pending", "pending", "rejected", "paused", "paused", "deleted", "deleted", null, null,
    ]);
  });

  it("reads message_template_status_update webhooks", () => {
    const wrap = (value: object) => ({ object: "whatsapp_business_account", entry: [{ id: "102290129340398", time: 1739321024, changes: [{ field: "message_template_status_update", value }] }] });
    expect(
      waParseWebhook(wrap({ event: "REJECTED", message_template_id: 1689556908129832, message_template_name: "reminder_24h_v1", message_template_language: "en-US", reason: "INVALID_FORMAT", rejection_info: { reason: "Your template has parameters placed next to each other", recommendation: "Separate them" } })),
    ).toEqual([{ kind: "template", wabaId: "102290129340398", templateId: "1689556908129832", name: "reminder_24h_v1", language: "en-US", event: "REJECTED", reason: "INVALID_FORMAT: Your template has parameters placed next to each other" }]);
    expect(waParseWebhook(wrap({ event: "APPROVED", message_template_id: 5, message_template_name: "x", message_template_language: "en", reason: "NONE" }))[0]).toMatchObject({ event: "APPROVED", reason: null });
    expect(waParseWebhook(wrap({ message_template_id: 5 }))).toEqual([]);
    // An id past 2^53 arrives rounded: not trusted; the name and language (unique on the account) find the template.
    const big = (extra: string) => JSON.parse(`{"event":"PAUSED","message_template_id":98765432109876543${extra}}`) as object;
    expect(waParseWebhook(wrap(big(',"message_template_name":"x","message_template_language":"en"')))[0]).toMatchObject({ templateId: null, name: "x", language: "en" });
    expect(waParseWebhook(wrap(big("")))).toEqual([]);
  });
});
