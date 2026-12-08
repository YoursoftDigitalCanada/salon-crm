// Phase 11: workflow messages by WhatsApp (PLAN.md §2I "rebooking/birthday nudges", review log #65). The workflow step
// "send by WhatsApp" now sends the salon's approved template, to a client who opted in to WhatsApp. Marketing templates
// (we-miss-you, birthday) carry a "Sent by" footer and an Unsubscribe link button to the client's own unsubscribe page,
// which names the salon with its address and phone (CASL, Regulations s.2(2)). CHANNELS_MODE=fake plays Meta.
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const TUESDAY = nextWeekday(2);
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9196${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Sent = { method: string; body: Record<string, unknown> };
type Comp = { type: string; sub_type?: string; index?: string; parameters: Array<{ type: string; text?: string }> };

/** A salon with WhatsApp connected and its English templates for these events approved by Meta. */
async function waSalon(approve: string[]): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  for (const e of approve) {
    expect((await call(h, "POST", `/whatsapp/templates/${e}/submit?locale=en`, { token: s.token })).status).toBe(200);
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: su.wabaId, name: `${e}_v1`, language: "en", event: "APPROVED" } })).status).toBe(200);
  }
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
async function completedVisit(s: Salon, clientId: string, time: string) {
  const r = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, time), clientId } });
  if (r.status !== 201) throw new Error(`book: ${r.status} ${JSON.stringify(r.body)}`);
  expect((await call(h, "POST", `/appointments/${r.body.id}/complete`, { token: s.token, body: {} })).status).toBe(200);
  return r.body.id as string;
}
async function flow(s: Salon) {
  const r = await call(h, "POST", "/workflows", {
    token: s.token,
    body: { name: "WhatsApp after the visit", triggerType: "appointment.completed", steps: [{ type: "send_whatsapp", event: "thank_you" }, { type: "send_whatsapp", event: "reactivation" }], isActive: true },
  });
  expect(r.status).toBe(201);
  return r.body.id as string;
}
const runsOf = (s: Salon, id: string) => call(h, "GET", `/workflows/${id}/runs`, { token: s.token }).then((r) => r.body.data as { log: { outcome: string; detail?: string }[] }[]);
const logOf = (s: Salon, clientId: string) =>
  q("SELECT event, channel, status, payload FROM notification_log WHERE tenant_id = $1 AND client_id = $2 AND event IN ('thank_you', 'reactivation') ORDER BY event", [s.tenantId, clientId]) as Promise<
    { event: string; channel: string; status: string; payload: Record<string, unknown> }[]
  >;
async function settled(s: Salon, clientId: string, count: number) {
  let rows = await logOf(s, clientId);
  for (let i = 0; i < 100 && (rows.length < count || rows.some((l) => l.status === "queued")); i++) {
    await new Promise((r) => setTimeout(r, 50));
    rows = await logOf(s, clientId);
  }
  return rows;
}
const sent = async (s: WaSalon, mobile: string) =>
  ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data
    .filter((c) => c.method === "messages" && c.body.to === mobile.slice(1))
    .map((c) => c.body.template as { name: string; components: Comp[] });

describe("marketing templates on WhatsApp", () => {
  it("carry the salon's name in the footer and an Unsubscribe link button; service templates don't", async () => {
    const s = await waSalon(["reactivation", "thank_you"]);
    const rows = await q("SELECT event_key, category, components FROM wa_templates WHERE tenant_id = $1 ORDER BY event_key", [s.tenantId]);
    const [react, thanks] = rows as { event_key: string; category: string; components: { meta: Array<Record<string, unknown>> } }[];
    expect([react!.event_key, react!.category]).toEqual(["reactivation", "marketing"]);
    const name = (await q("SELECT name FROM tenants WHERE id = $1", [s.tenantId]))[0].name as string;
    expect(react!.components.meta.find((c) => c.type === "FOOTER")).toEqual({ type: "FOOTER", text: `Sent by ${name}`.slice(0, 60) });
    expect(react!.components.meta.find((c) => c.type === "BUTTONS")).toEqual({
      type: "BUTTONS",
      buttons: [{ type: "URL", text: "Unsubscribe", url: expect.stringMatching(/^https?:\/\/.+\/unsubscribe\/\{\{1\}\}$/), example: [expect.any(String)] }],
    });
    expect(thanks!.event_key).toBe("thank_you");
    expect(thanks!.components.meta.map((c) => c.type)).toEqual(["BODY"]);
    // The template page lists the link button with the rest.
    const view = await call(h, "GET", "/whatsapp/templates?locale=en", { token: s.token });
    expect(view.body.data.find((t: { event: string }) => t.event === "reactivation").buttons).toEqual(["Unsubscribe"]);
  });

  it("a package or membership notice (review log #67) stays a utility template, with the same footer and Unsubscribe link", async () => {
    const s = await waSalon(["package_expiring"]);
    const [t] = (await q("SELECT category, status, components FROM wa_templates WHERE tenant_id = $1 AND event_key = 'package_expiring'", [s.tenantId])) as { category: string; status: string; components: { meta: Array<Record<string, unknown>> } }[];
    expect([t!.category, t!.status]).toEqual(["utility", "approved"]);
    expect(t!.components.meta.map((c) => c.type)).toEqual(["BODY", "FOOTER", "BUTTONS"]);
    expect(t!.components.meta.find((c) => c.type === "BUTTONS")).toMatchObject({ buttons: [{ type: "URL", text: "Unsubscribe" }] });
  });
});

describe("the workflow step 'send by WhatsApp'", () => {
  it("sends the approved templates to a client who opted in; the marketing one's link opens their unsubscribe page with the salon's details", async () => {
    const s = await waSalon(["reactivation", "thank_you"]);
    await q("UPDATE branches SET address = '12 King St W', city = 'Toronto', phone = '+14165550142' WHERE tenant_id = $1", [s.tenantId]);
    const flowId = await flow(s);
    const mobile = phone();
    const c = await client(s, { phone: mobile, optInWhatsapp: true, optInMarketing: true }); // QA B: WhatsApp marketing needs marketing consent too
    await completedVisit(s, c, "10:00");
    expect((await runsOf(s, flowId))[0]!.log.map((l) => [l.outcome, l.detail])).toEqual([["sent", "whatsapp"], ["sent", "whatsapp"], ["done", undefined]]);
    const log = await settled(s, c, 2);
    expect(log.map((l) => [l.event, l.channel, l.status])).toEqual([["reactivation", "whatsapp", "sent"], ["thank_you", "whatsapp", "sent"]]);
    expect(log[1]!.payload).toEqual({ template: "thank_you_v1", language: "en", params: expect.any(Array), buttons: [] });

    const msgs = await sent(s, mobile);
    const thanks = msgs.find((m) => m.name === "thank_you_v1")!;
    expect(thanks.components.map((x) => x.type)).toEqual(["body"]);
    const react = msgs.find((m) => m.name === "reactivation_v1")!;
    const link = react.components.find((x) => x.type === "button")!;
    expect(link).toMatchObject({ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text" }] });
    const token = link.parameters[0]!.text!;
    expect(token).toBe((log[0]!.payload as { link: string }).link);
    const page = await call(h, "GET", `/public/unsubscribe/${token}`, { origin: null });
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ address: "12 King St W, Toronto", phone: "+14165550142", unsubscribed: false });
    // One press there and the next marketing message doesn't go.
    expect((await call(h, "POST", `/public/unsubscribe/${token}`, { origin: null })).status).toBe(200);
    await completedVisit(s, c, "12:00");
    expect((await runsOf(s, flowId))[0]!.log.map((l) => [l.outcome, l.detail])).toEqual([["skipped", "no_whatsapp"], ["skipped", "no_whatsapp"], ["done", undefined]]);
  });

  it("not sent: no WhatsApp opt-in (its opt-in is also the consent to WhatsApp offers, review log #44), or a marketing template without the unsubscribe link", async () => {
    const s = await waSalon(["reactivation", "thank_you"]);
    const flowId = await flow(s);
    await completedVisit(s, await client(s, { phone: phone() }), "10:00");
    expect((await runsOf(s, flowId))[0]!.log.map((l) => l.detail)).toEqual(["no_whatsapp", "no_whatsapp", undefined]);

    // A marketing template approved without the link (made before it, or changed at Meta) isn't used.
    await q("UPDATE wa_templates SET components = jsonb_set(components, '{meta}', (SELECT jsonb_agg(x) FROM jsonb_array_elements(components->'meta') x WHERE x->>'type' = 'BODY')) WHERE tenant_id = $1 AND event_key = 'reactivation'", [s.tenantId]);
    await completedVisit(s, await client(s, { phone: phone(), optInWhatsapp: true, optInMarketing: true }), "12:00"); // QA B
    expect((await runsOf(s, flowId))[0]!.log.map((l) => [l.outcome, l.detail])).toEqual([["sent", "whatsapp"], ["skipped", "no_template"], ["done", undefined]]);
  });
});
