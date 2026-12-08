// Phase 10 campaigns (PLAN.md §2I "Marketing campaigns: pick a segment → template → schedule → delivery/open stats",
// §9 campaign.send, acceptance #9 "a campaign goes to a segment, skipping opted-out clients"; review log #47).
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, joinAs, openHarness, uniqueEmail } from "./support";
import { CampaignsService } from "../src/modules/messaging/campaigns.service";
import { NotifyService } from "../src/modules/messaging/notify.service";
import { REDIS } from "../src/infra/infra.module";
import type { Redis } from "ioredis";

let h: Harness;
let svc: CampaignsService;
let notify: NotifyService;
beforeAll(async () => {
  h = await openHarness();
  svc = h.app.get(CampaignsService);
  notify = h.app.get(NotifyService);
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const HOUR = 3_600_000;

async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { lastName: "Test", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
async function segmentOf(s: Salon, tagName: string) {
  const tag = (await call(h, "POST", "/tags", { token: s.token, body: { name: tagName } })).body.id as string;
  const seg = await call(h, "POST", "/segments", { token: s.token, body: { name: `${tagName} clients`, filter: { tagIds: [tag] } } });
  return { tag, segment: seg.body.id as string };
}
const mail = { name: "Spring offer", channel: "email", subject: "Spring at {{salon}}", body: "Hi {{first_name}}, 20% off colour this month." };
async function create(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/campaigns", { token: s.token, body: { ...mail, ...body } });
  if (r.status !== 201) throw new Error(`campaign: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const get = (s: Salon, id: string) => call(h, "GET", `/campaigns/${id}`, { token: s.token }).then((r) => r.body);
/** Sending is queued: wait until it has gone out and each message has had its try. */
async function settled(s: Salon, id: string) {
  for (let i = 0; i < 200; i++) {
    const c = await get(s, id);
    if (c.status === "sent" && c.stats.queued === 0) return c;
    // Messages are queued 2 s a batch apart: try the waiting ones now rather than wait.
    for (const r of await q("SELECT id FROM notification_log WHERE tenant_id = $1 AND event = 'campaign' AND status = 'queued'", [s.tenantId])) await notify.attempt(s.tenantId, r.id);
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`campaign ${id} didn't go out: ${JSON.stringify(await get(s, id))}`);
}

describe("campaigns", () => {
  it("refuses what can't go out: an email with no subject, unknown words, a long text, another salon's segment; owners and managers only", async () => {
    const s = await salonIn(h);
    const bad = async (body: Record<string, unknown>, field: string) => {
      const r = await call(h, "POST", "/campaigns", { token: s.token, body: { ...mail, ...body } });
      expect([field, r.status]).toEqual([field, 400]);
      expect(Object.keys(r.body.error?.fields ?? {})).toContain(field);
    };
    await bad({ subject: " " }, "subject");
    await bad({ body: "Hi {{name}}" }, "body");
    await bad({ body: "Hi {{first_name}" }, "body");
    await bad({ channel: "sms", body: "x".repeat(641) }, "body");
    await bad({ name: "" }, "name");
    await bad({ channel: "fax" }, "channel"); // was "voice", a channel since Phase 13 (call-campaigns.spec.ts)
    const other = await salonIn(h);
    const theirs = await segmentOf(other, "VIP");
    await bad({ segmentId: theirs.segment }, "segmentId");

    // A text keeps no subject; the words are checked in it too.
    const id = await create(s, { channel: "sms", subject: "ignored" });
    const c = await get(s, id);
    expect(c).toEqual(expect.objectContaining({ status: "draft", channel: "sms", subject: null, toEveryone: true, segment: null }));
    const put = await call(h, "PUT", `/campaigns/${id}`, { token: s.token, body: { ...mail, name: "Spring offer 2" } });
    expect(put.body).toEqual(expect.objectContaining({ name: "Spring offer 2", channel: "email", subject: "Spring at {{salon}}" }));
    expect((await q("SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at", [id])).map((r) => r.action)).toEqual(["campaign.create", "campaign.update"]);

    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", "/campaigns", { token: desk.token })).status).toBe(403);
    expect((await call(h, "GET", `/campaigns/${id}`, { token: other.token })).status).toBe(404);
  });

  it("goes to the segment, skipping clients with no consent or no address; counts opens and clicks", async () => {
    const s = await salonIn(h);
    const { tag, segment } = await segmentOf(s, "Colour");
    const asha = uniqueEmail("asha");
    const ben = uniqueEmail("ben");
    const yes = await client(s, { firstName: "Asha", email: asha, optInEmail: true, tagIds: [tag] });
    const implied = await client(s, { firstName: "Ben", email: ben, tagIds: [tag] });
    await q("UPDATE clients SET last_visit_at = now() - interval '30 days' WHERE id = $1", [implied]);
    const no = await client(s, { firstName: "Cara", email: uniqueEmail("cara"), tagIds: [tag] });
    await client(s, { firstName: "Dev", phone: "+14165550177", optInMarketing: true, tagIds: [tag] });
    const out = await client(s, { firstName: "Eli", email: uniqueEmail("eli"), optInMarketing: true });

    const aud = await call(h, "GET", `/campaigns/audience?segmentId=${segment}&channel=email`, { token: s.token });
    expect(aud.body).toEqual({ total: 4, reachable: 3, consenting: 2, connected: true });
    expect((await call(h, "GET", "/campaigns/audience?channel=email", { token: s.token })).body).toEqual(expect.objectContaining({ total: 5, consenting: 3 }));

    const id = await create(s, { segmentId: segment });
    const r = await call(h, "POST", `/campaigns/${id}/send`, { token: s.token, body: {} });
    expect(r.status).toBe(200);
    const done = await settled(s, id);
    expect(done.stats).toEqual(expect.objectContaining({ audience: 4, noContact: 1, noConsent: 1, recipients: 2, sent: 2, failed: 0, opened: 0, clicked: 0 }));

    const msgs = await q("SELECT client_id, recipient, subject, body, link FROM notification_log WHERE tenant_id = $1 AND event = 'campaign' ORDER BY recipient", [s.tenantId]);
    expect(msgs.map((m) => m.client_id).sort()).toEqual([yes, implied].sort());
    expect(msgs.find((m) => m.client_id === no)).toBeUndefined();
    expect(msgs.find((m) => m.client_id === out)).toBeUndefined();
    const toAsha = msgs.find((m) => m.client_id === yes)!;
    expect(toAsha.subject).toMatch(/^Spring at /);
    expect(toAsha.body).toMatch(/^Hi Asha, 20% off colour this month\.\n\n/);
    expect(toAsha.body).toMatch(/Unsubscribe/);
    expect(toAsha.link).toMatch(/\/api\/v1\/public\/campaigns\/[0-9a-f]{64}\.[\w-]{22}\/click$/);
    // The email carries its open pixel.
    // (The dev mailbox's list leaves the HTML out: read it where it's kept.)
    const box = (await h.app.get<Redis>(REDIS).lrange("dev:mail", 0, 499)).map((r) => JSON.parse(r) as { to: string; html: string }).find((m) => m.to === asha)!;
    expect(box.html).toContain(`${toAsha.link.replace(/\/click$/, "/open.gif")}`);

    // Sending again: it's gone out.
    expect((await call(h, "POST", `/campaigns/${id}/send`, { token: s.token, body: {} })).status).toBe(409);
    expect((await call(h, "PUT", `/campaigns/${id}`, { token: s.token, body: mail })).status).toBe(409);

    // Opens and clicks: once each; a click is an open; a token that isn't ours counts nothing and still answers.
    const path = (link: string) => link.slice(link.indexOf("/api/v1") + "/api/v1".length);
    const pixel = await call(h, "GET", path(toAsha.link).replace(/\/click$/, "/open.gif"));
    expect([pixel.status, pixel.headers["content-type"]]).toEqual([200, "image/gif"]);
    await call(h, "GET", path(toAsha.link).replace(/\/click$/, "/open.gif"));
    const toBen = msgs.find((m) => m.client_id === implied)!;
    const click = await call(h, "GET", path(toBen.link));
    expect(click.status).toBe(302);
    const slug = (await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))[0].slug;
    expect(click.headers.location).toMatch(new RegExp(`/b/${slug}$`));
    const forged = await call(h, "GET", path(toBen.link).replace(/\.[\w-]{22}\//, ".AAAAAAAAAAAAAAAAAAAAAA/"));
    expect(forged.status).toBe(302);
    expect(forged.headers.location).not.toMatch(/\/b\//);
    expect((await get(s, id)).stats).toEqual(expect.objectContaining({ opened: 2, clicked: 1 }));

    const rec = await call(h, "GET", `/campaigns/${id}/recipients`, { token: s.token });
    expect(rec.body.total).toBe(2);
    expect(rec.body.data.map((x: { client: { name: string }; recipient: string; status: string; openedAt: string | null; clickedAt: string | null }) => [x.client.name, x.recipient, x.status, !!x.openedAt, !!x.clickedAt])).toEqual([
      ["Asha Test", asha, "sent", true, false],
      ["Ben Test", ben, "sent", true, true],
    ]);
    // Its messages are in the message log too.
    expect((await call(h, "GET", "/messaging/log?q=campaign", { token: s.token })).body.data).toHaveLength(2);
  });

  it("schedules for later, goes back to draft, and goes out when due; never twice, even picked up after a stop", async () => {
    const s = await salonIn(h);
    await client(s, { firstName: "Asha", email: uniqueEmail("a"), optInMarketing: true });
    await client(s, { firstName: "Ben", phone: "+14165550166", optInSms: true });
    const id = await create(s, { channel: "sms", subject: null, body: "{{first_name}}, new hours from Monday." });
    const now = Date.now();
    const send = (at: string | null) => call(h, "POST", `/campaigns/${id}/send`, { token: s.token, body: { at } });
    expect((await send(new Date(now - 60_000).toISOString())).body.error.fields).toHaveProperty("at");
    expect((await send(new Date(now + 400 * 24 * HOUR).toISOString())).body.error.fields).toHaveProperty("at");
    const at = new Date(now + HOUR).toISOString();
    expect((await send(at)).body).toEqual(expect.objectContaining({ status: "scheduled", scheduledAt: at }));

    await svc.tick(now);
    expect((await get(s, id)).status).toBe("scheduled");
    expect((await call(h, "POST", `/campaigns/${id}/unschedule`, { token: s.token })).body).toEqual(expect.objectContaining({ status: "draft", scheduledAt: null }));
    expect((await call(h, "POST", `/campaigns/${id}/unschedule`, { token: s.token })).status).toBe(409);
    await send(at);
    await svc.tick(now + 2 * HOUR);
    const done = await settled(s, id);
    expect(done.stats).toEqual(expect.objectContaining({ audience: 2, noContact: 1, recipients: 1, sent: 1 }));
    expect((await q("SELECT body FROM notification_log WHERE tenant_id = $1 AND event = 'campaign'", [s.tenantId]))[0].body).toMatch(/^Ben, new hours from Monday\./);

    // The server stopped half-way: picked up again ten minutes on; nothing goes twice.
    // (updated_at follows every change, so the stop is ten minutes of clock instead.)
    await q("UPDATE campaigns SET status = 'sending' WHERE id = $1", [id]);
    await svc.tick(Date.now());
    expect((await get(s, id)).status).toBe("sending");
    await svc.tick(Date.now() + 11 * 60_000);
    expect((await get(s, id)).status).toBe("sent");
    expect((await q("SELECT count(*)::int AS n FROM notification_log WHERE tenant_id = $1 AND event = 'campaign'", [s.tenantId]))[0].n).toBe(1);
    expect((await q("SELECT count(*)::int AS n FROM campaign_recipients WHERE campaign_id = $1", [id]))[0].n).toBe(1);

    // A sent one can be deleted; its messages stay in the log.
    expect((await call(h, "DELETE", `/campaigns/${id}`, { token: s.token })).status).toBe(200);
    expect((await call(h, "GET", "/campaigns", { token: s.token })).body.data).toEqual([]);
  });

  it("a deleted segment never turns into everyone; Telegram must be connected", async () => {
    const s = await salonIn(h);
    const { tag, segment } = await segmentOf(s, "VIP");
    await client(s, { firstName: "Asha", email: uniqueEmail("a"), optInMarketing: true, tagIds: [tag] });
    await client(s, { firstName: "Ben", email: uniqueEmail("b"), optInMarketing: true });
    const id = await create(s, { segmentId: segment });
    const now = Date.now();
    await call(h, "POST", `/campaigns/${id}/send`, { token: s.token, body: { at: new Date(now + HOUR).toISOString() } });
    expect((await call(h, "DELETE", `/segments/${segment}`, { token: s.token })).status).toBe(204);
    await svc.tick(now + 2 * HOUR);
    const back = await get(s, id);
    expect(back).toEqual(expect.objectContaining({ status: "draft", scheduledAt: null }));
    expect(back.stats.error).toBe("segment_deleted");
    expect(back.segment).toEqual(expect.objectContaining({ deleted: true }));
    expect((await q("SELECT count(*)::int AS n FROM notification_log WHERE tenant_id = $1 AND event = 'campaign'", [s.tenantId]))[0].n).toBe(0);
    // Gone outright (the foreign key empties it): still not everyone.
    await q("UPDATE campaigns SET segment_id = NULL WHERE id = $1", [id]);
    expect((await call(h, "POST", `/campaigns/${id}/send`, { token: s.token, body: {} })).body.error.fields).toHaveProperty("segmentId");

    const tg = await create(s, { channel: "telegram", subject: null });
    const r = await call(h, "POST", `/campaigns/${tg}/send`, { token: s.token, body: {} });
    expect(r.status).toBe(400);
    expect(r.body.error.fields.channel[0]).toMatch(/Connect Telegram first/);
    expect((await call(h, "GET", "/campaigns/audience?channel=telegram", { token: s.token })).body.connected).toBe(false);
  });
});
