// Phase 11: marketing broadcasts on WhatsApp (PLAN.md §2I "Marketing broadcasts to segments with opt-in checks, 24h
// session-window rules, per-tenant messaging tier/quality tracking"; review log #70). A WhatsApp campaign goes out only
// as its own MARKETING template once Meta approves it, only to clients who opted in to WhatsApp (and may get
// marketing), with the salon's name and the client's unsubscribe link. Meta's messaging limit (TIER_50 … TIER_UNLIMITED,
// people a business may start a message to in a moving 24 hours, outside a customer service window) is read from Meta
// and its webhook: those over it wait and go as room frees up; clients who wrote in the last 24 hours don't use it.
// CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";
import { CampaignsService } from "../src/modules/messaging/campaigns.service";
import { NotifyService } from "../src/modules/messaging/notify.service";

let h: Harness;
let svc: CampaignsService;
let notify: NotifyService;
beforeAll(async () => {
  h = await openHarness();
  svc = h.app.get(CampaignsService);
  notify = h.app.get(NotifyService);
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9192${String(Date.now() % 100_000).padStart(5, "0")}${String(++n % 1000).padStart(3, "0")}`;
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Sent = { method: string; body: { to?: string; type?: string; template?: { name: string; language: { code: string }; components: Array<{ type: string; sub_type?: string; parameters: Array<{ type: string; text?: string }> }> } } };

async function waSalon(): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
async function client(s: Salon, firstName: string, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName, lastName: "Shah", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const offer = { name: "Colour week", channel: "whatsapp", body: "Hi {{first_name}}, colour is 20% off this week at {{salon}}. Reply to book!" };
async function campaign(s: Salon, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/campaigns", { token: s.token, body: { ...offer, ...body } });
  if (r.status !== 201) throw new Error(`campaign: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const get = (s: Salon, id: string) => call(h, "GET", `/campaigns/${id}`, { token: s.token }).then((r) => r.body);
/** Sends the campaign's template to Meta and approves it there. */
async function approved(s: WaSalon, id: string) {
  const r = await call(h, "POST", `/campaigns/${id}/whatsapp`, { token: s.token });
  expect(r.status).toBe(200);
  expect(r.body.whatsapp).toMatchObject({ status: "pending", current: true });
  const name = r.body.whatsapp.name as string;
  expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: s.wabaId, name, language: "en", event: "APPROVED" } })).status).toBe(200);
  return name;
}
/** Waits until `ok`, trying queued campaign messages now rather than 2 s a batch apart. */
type View = { status: string; stats: { audience: number; noContact: number; noConsent: number; recipients: number; queued: number; sent: number; waiting: number }; whatsapp: { status: string; name: string } | null };
async function until(s: Salon, id: string, ok: (c: View) => boolean): Promise<View> {
  for (let i = 0; i < 200; i++) {
    const c = (await get(s, id)) as View;
    if (ok(c)) return c;
    for (const r of await q("SELECT id FROM notification_log WHERE tenant_id = $1 AND event = 'campaign' AND status = 'queued'", [s.tenantId])) await notify.attempt(s.tenantId, r.id);
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`campaign ${id}: ${JSON.stringify(await get(s, id))}`);
}
const sent = async (s: WaSalon) => ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data.filter((c) => c.method === "messages");
const say = (s: WaSalon, from: string, text: string) => {
  const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, contacts: [{ profile: { name: "Zed" }, wa_id: from.slice(1) }], messages: [{ from: from.slice(1), id: `wamid.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }] } }] }] });
  return h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
};

describe("WhatsApp broadcasts", () => {
  it("go out only as the campaign's approved marketing template, only to clients who opted in to WhatsApp, with their own unsubscribe link", async () => {
    const s = await waSalon();
    // Connecting read the number's quality and limit from Meta.
    expect((await call(h, "GET", "/whatsapp/account", { token: s.token })).body.account).toMatchObject({ qualityRating: "GREEN", messagingLimit: "TIER_250", dailyLimit: 250 });

    // Meta's rules for a template, checked as it's saved.
    const bad = await call(h, "POST", "/campaigns", { token: s.token, body: { ...offer, body: "{{first_name}}, colour is 20% off" } });
    expect([bad.status, Object.keys(bad.body.error.fields)]).toEqual([400, ["body"]]);
    expect((await call(h, "POST", "/campaigns", { token: s.token, body: { ...offer, body: "Hi {{first_name}} {{salon}} here" } })).status).toBe(400);

    const id = await campaign(s);
    expect((await get(s, id)).whatsapp).toBeNull();
    const early = await call(h, "POST", `/campaigns/${id}/send`, { token: s.token, body: {} });
    expect([early.status, early.body.error.code]).toEqual([409, "WA_TEMPLATE_NOT_APPROVED"]);

    const r = await call(h, "POST", `/campaigns/${id}/whatsapp`, { token: s.token });
    expect(r.body.whatsapp).toMatchObject({ status: "pending", current: true, name: expect.stringMatching(/^campaign_[0-9a-f]{12}_v1$/) });
    const [tpl] = await q("SELECT category, language, components FROM wa_templates WHERE tenant_id = $1 AND event_key = $2", [s.tenantId, `campaign:${id}`]);
    expect([tpl.category, tpl.language]).toEqual(["marketing", "en"]);
    expect(tpl.components.meta.map((c: { type: string }) => c.type)).toEqual(["BODY", "FOOTER", "BUTTONS"]);
    expect(tpl.components.meta[0].text).toBe("Hi {{1}}, colour is 20% off this week at {{2}}. Reply to book!");
    expect(tpl.components.meta[2].buttons[0]).toMatchObject({ type: "URL", text: "Unsubscribe" });
    // In review: no second one, and the text waits.
    expect((await call(h, "POST", `/campaigns/${id}/whatsapp`, { token: s.token })).status).toBe(409);
    expect((await call(h, "PUT", `/campaigns/${id}`, { token: s.token, body: { ...offer, body: "Hi {{first_name}}, something else." } })).status).toBe(409);
    // The event templates' page doesn't list it.
    const page = (await call(h, "GET", "/whatsapp/templates?locale=en", { token: s.token })).body as { other: unknown[] };
    expect(page.other).toEqual([]);

    const name = r.body.whatsapp.name as string;
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: s.wabaId, name, language: "en", event: "APPROVED" } })).status).toBe(200);
    expect((await get(s, id)).whatsapp).toMatchObject({ status: "approved", current: true });

    const [ann, ben] = [phone(), phone()];
    const annId = await client(s, "Ann", { phone: ann, optInWhatsapp: true, optInMarketing: true }); // QA B: WhatsApp marketing needs marketing consent too
    await client(s, "Ben", { phone: ben, optInMarketing: true }); // may get marketing, but not on WhatsApp
    await client(s, "Cara", { optInWhatsapp: false, email: `cara.${Date.now()}@example.com` }); // no phone
    const aud = await call(h, "GET", "/campaigns/audience?channel=whatsapp", { token: s.token });
    expect(aud.body).toMatchObject({ total: 3, reachable: 2, consenting: 1, connected: true, whatsapp: { tier: "TIER_250", quality: "GREEN", dailyLimit: 250, usedToday: 0 } });

    expect((await call(h, "POST", `/campaigns/${id}/send`, { token: s.token, body: {} })).status).toBe(200);
    const done = await until(s, id, (c) => c.status === "sent" && c.stats.queued === 0);
    expect(done.stats).toMatchObject({ audience: 3, noContact: 1, noConsent: 1, recipients: 1, sent: 1, waiting: 0 });
    const [log] = await q("SELECT recipient, body, payload FROM notification_log WHERE tenant_id = $1 AND event = 'campaign'", [s.tenantId]);
    const salon = (await q("SELECT name FROM tenants WHERE id = $1", [s.tenantId]))[0].name as string;
    expect(log.recipient).toBe(ann);
    expect(log.body).toBe(`Hi Ann, colour is 20% off this week at ${salon}. Reply to book!`);
    expect(log.payload).toMatchObject({ template: name, language: "en", params: ["Ann", salon], buttons: [], link: expect.any(String) });
    const msg = (await sent(s)).find((m) => m.body.template?.name === name)!;
    expect(msg.body.to).toBe(ann.slice(1));
    expect(msg.body.template!.components.find((c) => c.type === "button")!.parameters[0]!.text).toBe(log.payload.link);
    // The unsubscribe link is Ann's own.
    expect((await call(h, "GET", `/public/unsubscribe/${log.payload.link}`, { origin: null })).status).toBe(200);
    expect((await q("SELECT client_id FROM campaign_recipients WHERE campaign_id = $1", [id])).map((x) => x.client_id)).toEqual([annId]);

    // Used today: one person.
    expect((await call(h, "GET", "/campaigns/audience?channel=whatsapp", { token: s.token })).body.whatsapp).toMatchObject({ usedToday: 1 });
  });

  it("keeps under Meta's messaging limit: the rest wait and go as it rises; someone who wrote today doesn't count", async () => {
    const s = await waSalon();
    await call(h, "POST", "/dev/whatsapp/limit", { origin: null, body: { wabaId: s.wabaId, phoneNumberId: s.phoneNumberId, tier: "TIER_50" } });
    const people: string[] = [];
    for (let i = 0; i < 52; i++) {
      const p = phone();
      people.push(p);
      await client(s, `Guest${i}`, { phone: p, optInWhatsapp: true, optInMarketing: true }); // QA B
    }
    // Zed wrote to the salon an hour ago: inside his 24 hours, he takes no room.
    const zed = phone();
    await client(s, "Zed", { phone: zed, optInWhatsapp: true, optInMarketing: true }); // QA B
    expect((await say(s, zed, "Do you open on Sunday?")).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 300));

    const id = await campaign(s);
    await approved(s, id);
    expect((await call(h, "POST", `/campaigns/${id}/send`, { token: s.token, body: {} })).status).toBe(200);
    const first = await until(s, id, (c) => c.stats.waiting > 0 && c.stats.queued === 0);
    expect(first.status).toBe("sending");
    expect(first.stats).toMatchObject({ audience: 53, recipients: 51, waiting: 2 });
    expect((await call(h, "GET", "/whatsapp/account", { token: s.token })).body.account).toMatchObject({ messagingLimit: "TIER_50", dailyLimit: 50 });

    // Meta raises the limit (its webhook); the next pass sends the two who waited, and nobody twice.
    const up = await call(h, "POST", "/dev/whatsapp/limit", { origin: null, body: { wabaId: s.wabaId, phoneNumberId: s.phoneNumberId, tier: "TIER_2K", webhook: true } });
    expect(up.body).toEqual({ ok: true, updated: 1 });
    expect((await call(h, "GET", "/whatsapp/account", { token: s.token })).body.account).toMatchObject({ messagingLimit: "TIER_2K", dailyLimit: 2000 });
    await svc.tick(Date.now() + 11 * 60_000);
    const last = await until(s, id, (c) => c.status === "sent" && c.stats.queued === 0);
    expect(last.stats).toMatchObject({ recipients: 53, waiting: 0 });
    expect(await q("SELECT count(*)::int AS n FROM notification_log WHERE tenant_id = $1 AND event = 'campaign'", [s.tenantId])).toEqual([{ n: 53 }]);
  });

  it("a template Meta pauses before the time puts a scheduled campaign back to draft; a new text needs a new template", async () => {
    const s = await waSalon();
    await client(s, "Ann", { phone: phone(), optInWhatsapp: true });
    const id = await campaign(s);
    const name = await approved(s, id);
    const at = new Date(Date.now() + 3_600_000).toISOString();
    expect((await call(h, "POST", `/campaigns/${id}/send`, { token: s.token, body: { at } })).body.status).toBe("scheduled");
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: s.wabaId, name, language: "en", event: "PAUSED" } })).status).toBe(200);
    await svc.tick(Date.now() + 2 * 3_600_000);
    const back = await get(s, id);
    expect([back.status, back.stats.error, back.whatsapp.status]).toEqual(["draft", "template_off", "paused"]);

    // A new text: the old template no longer says it; it goes to Meta under a new name.
    const put = await call(h, "PUT", `/campaigns/${id}`, { token: s.token, body: { ...offer, body: "Hi {{first_name}}, colour is 25% off now at {{salon}}." } });
    expect(put.status).toBe(200);
    expect(put.body.whatsapp).toBeNull();
    expect((await call(h, "POST", `/campaigns/${id}/send`, { token: s.token, body: {} })).status).toBe(409);
    const again = await call(h, "POST", `/campaigns/${id}/whatsapp`, { token: s.token });
    expect(again.body.whatsapp.name).toMatch(/_v2$/);
  });
});
