// QA edge cases for Phase 14's worker jobs (Dev A) on a real Postgres: the Meta Lead Ads ingest (many deliveries of one
// lead at once, Canadian and Indian phones, a Page that is another salon's, one leadgen id in two salons, a re-sent
// lead after it was removed) and the task-due notice (done / removed before the scan, reopened after it, due moved
// later, a deactivated assignee). Uses the Urban Edge demo salon (Canada) so it doesn't touch the Glow salon the
// meta-leads spec reconnects.
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { FAKE_META_LEADS, type FakeMetaLead, type MetaLeadJob } from "@salon/shared";
import { fakeMetaLeadsRead, type FakeStore } from "../src/leads/fake-graph";
import { ingestMetaLead, type MetaLeadDeps } from "../src/leads/ingest";
import { leadPhoneE164 } from "../src/leads/phone";
import { scanTasksDue } from "../src/leads/task-due";

const KEY = randomBytes(32).toString("base64");
const P = FAKE_META_LEADS;
const tenantId = DEMO.urban.id;
const pageId = `57${Date.now()}`;
const pageToken = `EAAfakeqa2${randomBytes(8).toString("hex")}`;
const H = 3_600_000;

let admin: PrismaClient;
let app: PrismaClient;
let owner: string;
const store = new Map<string, string>();
const fake: FakeStore = {
  get: async (k) => store.get(k) ?? null,
  decr: async (k) => {
    const v = Number(store.get(k) ?? 0) - 1;
    store.set(k, String(v));
    return v;
  },
};
const deps = (): MetaLeadDeps => ({ prisma: app, encryptionKey: KEY, fetch: fakeMetaLeadsRead(fake) });

function seal(plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", Buffer.from(KEY, "base64"), iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
let lg = 0;
function formFilled(fields: Record<string, string>, id = `9${Date.now()}${++lg}`): MetaLeadJob {
  const lead: FakeMetaLead = { id, pageId, formId: "900000000000001", created_time: "2026-12-01T10:00:00+0000", field_data: Object.entries(fields).map(([name, v]) => ({ name, values: [v] })) };
  store.set(`${P}lead:${id}`, JSON.stringify(lead));
  return { tenantId, pageId, leadgenId: id, formId: "900000000000001", createdTime: 1 };
}

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 20 });
  owner = (await admin.user.findUniqueOrThrow({ where: { email: DEMO.users.urbanOwner } })).id;
  store.set(`${P}token:${pageToken}`, JSON.stringify({ kind: "page", pageId }));
  await admin.metaLeadPage.deleteMany({ where: { tenantId } });
  await admin.metaLeadPage.create({ data: { tenantId, pageId, pageName: "Urban on Facebook" } });
  const data = { configEnc: seal(JSON.stringify({ pageId, pageToken })), status: "connected", deletedAt: null };
  await admin.integration.upsert({ where: { tenantId_provider: { tenantId, provider: "meta_leads" } }, create: { tenantId, provider: "meta_leads", ...data }, update: data });
});
afterAll(async () => {
  await admin.metaLeadPage.deleteMany({ where: { tenantId, pageId } });
  await admin.integration.updateMany({ where: { tenantId, provider: "meta_leads" }, data: { configEnc: null, status: "disconnected" } });
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});

describe("ingestMetaLead edges", () => {
  it("50 deliveries of one lead at once make exactly one lead (one created, the rest duplicates)", async () => {
    const job = formFilled({ full_name: "Fifty Times", email: "fifty@example.test" });
    const outs = await Promise.allSettled(Array.from({ length: 50 }, () => ingestMetaLead(deps(), job)));
    const rejected = outs.filter((o) => o.status === "rejected").map((o) => String((o as PromiseRejectedResult).reason));
    expect(rejected).toEqual([]);
    const outcomes = outs.map((o) => (o as PromiseFulfilledResult<{ outcome: string }>).value.outcome);
    expect(outcomes.filter((o) => o === "created")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "duplicate")).toHaveLength(49);
    expect(await admin.lead.count({ where: { tenantId, metaLeadgenId: job.leadgenId } })).toBe(1);
    const lead = await admin.lead.findFirstOrThrow({ where: { tenantId, metaLeadgenId: job.leadgenId } });
    expect(await admin.inAppNotification.count({ where: { tenantId, type: "lead_new", link: `/deals/${lead.id}` } })).toBeGreaterThanOrEqual(1);
    const told = await admin.inAppNotification.groupBy({ by: ["userId"], where: { tenantId, type: "lead_new", link: `/deals/${lead.id}` }, _count: { _all: true } });
    expect(told.every((t) => t._count._all === 1)).toBe(true);
    expect(await admin.auditLog.count({ where: { tenantId, action: "lead.create", entityId: lead.id } })).toBe(1);
  });

  it("a Canadian salon reads a local 10-digit phone as +1; an Indian local number in Canada is kept as typed, without E.164", async () => {
    const job = formFilled({ full_name: "Maple Local", phone_number: "(416) 967-1111" });
    const out = await ingestMetaLead(deps(), job);
    expect(out.outcome).toBe("created");
    const l = await admin.lead.findFirstOrThrow({ where: { tenantId, metaLeadgenId: job.leadgenId } });
    expect(l.phoneE164).toBe("+14169671111");
    const job2 = formFilled({ full_name: "Wrong Country", phone_number: "98111 22334" });
    await ingestMetaLead(deps(), job2);
    const l2 = await admin.lead.findFirstOrThrow({ where: { tenantId, metaLeadgenId: job2.leadgenId } });
    expect([l2.phone, l2.phoneE164]).toEqual(["98111 22334", null]);
  });

  it("phone helper: India local / 0-trunk / E.164 agree; Canada local and E.164 agree", () => {
    expect(leadPhoneE164("98111 22334", "IN")).toBe("+919811122334");
    expect(leadPhoneE164("098111 22334", "IN")).toBe("+919811122334");
    expect(leadPhoneE164("+91 98111 22334", "CA")).toBe("+919811122334");
    expect(leadPhoneE164("416-967-1111", "CA")).toBe("+14169671111");
    expect(leadPhoneE164("+1 416 967 1111", "IN")).toBe("+14169671111");
    expect(leadPhoneE164("12", "CA")).toBeNull();
  });

  it("a job naming another salon's Page (or this salon with a Page it doesn't have) saves nothing", async () => {
    const job = formFilled({ full_name: "Cross Salon" });
    expect((await ingestMetaLead(deps(), { ...job, tenantId: DEMO.glow.id })).outcome).toBe("not_connected");
    expect(await admin.lead.count({ where: { metaLeadgenId: job.leadgenId } })).toBe(0);
  });

  it("record: one leadgen id already saved in another salon doesn't stop this salon's lead (dedupe is per salon)", async () => {
    const job = formFilled({ full_name: "Shared Id" });
    await admin.lead.create({ data: { tenantId: DEMO.glow.id, name: "Other salon's", source: "facebook", metaLeadgenId: job.leadgenId } });
    expect((await ingestMetaLead(deps(), job)).outcome).toBe("created");
    expect(await admin.lead.count({ where: { metaLeadgenId: job.leadgenId } })).toBe(2);
    expect(await admin.lead.count({ where: { tenantId, metaLeadgenId: job.leadgenId } })).toBe(1);
  });

  it("record: a lead re-sent after the salon removed it stays removed (duplicate, not made again)", async () => {
    const job = formFilled({ full_name: "Removed Then Resent" });
    const first = await ingestMetaLead(deps(), job);
    expect(first.outcome).toBe("created");
    await admin.lead.updateMany({ where: { tenantId, metaLeadgenId: job.leadgenId }, data: { deletedAt: new Date() } });
    const again = await ingestMetaLead(deps(), job);
    expect(again.outcome).toBe("duplicate");
    expect(await admin.lead.count({ where: { tenantId, metaLeadgenId: job.leadgenId } })).toBe(1);
    expect(await admin.lead.count({ where: { tenantId, metaLeadgenId: job.leadgenId, deletedAt: null } })).toBe(0);
  });

  it("a Page disconnected after the webhook was queued: the job saves nothing; connected again, a retry saves it", async () => {
    const job = formFilled({ full_name: "Between Connections" });
    await admin.metaLeadPage.deleteMany({ where: { tenantId } });
    await admin.integration.updateMany({ where: { tenantId, provider: "meta_leads" }, data: { configEnc: null, status: "disconnected" } });
    try {
      expect((await ingestMetaLead(deps(), job)).outcome).toBe("not_connected");
      expect(await admin.lead.count({ where: { tenantId, metaLeadgenId: job.leadgenId } })).toBe(0);
    } finally {
      await admin.metaLeadPage.create({ data: { tenantId, pageId, pageName: "Urban on Facebook" } });
      await admin.integration.updateMany({ where: { tenantId, provider: "meta_leads" }, data: { configEnc: seal(JSON.stringify({ pageId, pageToken })), status: "connected" } });
    }
    expect((await ingestMetaLead(deps(), job)).outcome).toBe("created");
  });
});

describe("task-due edges", () => {
  async function task(over: Record<string, unknown> = {}) {
    return admin.task.create({ data: { tenantId, title: `QA2 due ${randomUUID().slice(0, 6)}`, status: "todo", dueAt: new Date(Date.now() - H), assigneeUserId: owner, ...over } });
  }
  const told = (taskId: string, userId = owner) => admin.inAppNotification.count({ where: { tenantId, userId, type: "task_due", link: `/tasks/${taskId}` } });

  it("done or removed after falling due but before the scan: not told", async () => {
    const done = await task();
    const gone = await task();
    await admin.task.update({ where: { id: done.id }, data: { status: "done", completedAt: new Date() } });
    await admin.task.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    await scanTasksDue(app);
    expect([await told(done.id), await told(gone.id)]).toEqual([0, 0]);
  });

  it("record: reopened after the notice with the same due time is not told again", async () => {
    const t = await task();
    await scanTasksDue(app);
    expect(await told(t.id)).toBe(1);
    await admin.task.update({ where: { id: t.id }, data: { status: "done", completedAt: new Date() } });
    await admin.task.update({ where: { id: t.id }, data: { status: "todo", completedAt: null } });
    await scanTasksDue(app);
    expect(await told(t.id)).toBe(1);
  });

  it("record: due moved later after the notice is not told at once, and is told again once the new time passes", async () => {
    const t = await task();
    await scanTasksDue(app);
    expect(await told(t.id)).toBe(1);
    const later = new Date(Date.now() + 2 * H);
    await admin.task.update({ where: { id: t.id }, data: { dueAt: later } });
    await scanTasksDue(app);
    expect(await told(t.id)).toBe(1);
    await scanTasksDue(app, new Date(later.getTime() + 60_000));
    expect(await told(t.id)).toBe(2);
    await scanTasksDue(app, new Date(later.getTime() + 120_000));
    expect(await told(t.id)).toBe(2);
  });

  it("due exactly now is told; one millisecond in the future is not", async () => {
    const now = new Date(Date.now() - 5_000);
    const exact = await task({ dueAt: now });
    const after = await task({ dueAt: new Date(now.getTime() + 1) });
    await scanTasksDue(app, now);
    expect([await told(exact.id), await told(after.id)]).toEqual([1, 0]);
  });

  it("an assignee whose membership is disabled is not told (and not told later when re-enabled with the same due time: record)", async () => {
    const u = await admin.user.create({ data: { email: `qa2.off.${Date.now()}@example.test`, name: "Off Member" } });
    const m = await admin.membership.create({ data: { tenantId, userId: u.id, role: "staff", status: "disabled" } });
    const t = await task({ assigneeUserId: u.id });
    await scanTasksDue(app);
    expect(await told(t.id, u.id)).toBe(0);
    await admin.membership.update({ where: { id: m.id }, data: { status: "active" } });
    await scanTasksDue(app);
    expect(await told(t.id, u.id)).toBe(0);
  });
});
