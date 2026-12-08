// Phase 14 meta-leads job on a real Postgres (PLAN.md §2F "Meta Lead Ads webhook → auto-create lead"): a Lead Ads lead
// read from the Graph API stand-in with the salon's Page token and saved once in its first open stage (source facebook,
// phone in E.164, the other answers as notes), the salon's owners and managers told (lead_new); the same leadgen id
// again or at once is one lead; a temporary Graph failure throws (BullMQ tries again) and the next try saves it; a token
// Meta refuses marks the integration `error`; a Page that isn't the salon's is skipped. Also Meta's answer parsing.
import { createCipheriv, randomBytes } from "node:crypto";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { FAKE_META_LEADS, type FakeMetaLead, type MetaLeadJob, type RelayMessage } from "@salon/shared";
import { fakeMetaLeadsRead, type FakeStore } from "../src/leads/fake-graph";
import { UnrecoverableError } from "bullmq";
import { backfillLeadPhones } from "../src/leads/backfill";
import { fetchMetaLead, leadFromFields, metaError, MetaPermissionDenied, MetaTokenExpired } from "../src/leads/graph";
import { ingestMetaLead, type MetaLeadDeps } from "../src/leads/ingest";
import { leadPhoneE164 } from "../src/leads/phone";

const KEY = randomBytes(32).toString("base64");
const P = FAKE_META_LEADS;
const tenantId = DEMO.glow.id;
const pageId = `55${Date.now()}`;
const pageToken = `EAAfakepage${randomBytes(8).toString("hex")}`;

let admin: PrismaClient;
let app: PrismaClient;
const store = new Map<string, string>();
const fake: FakeStore = {
  get: async (k) => store.get(k) ?? null,
  decr: async (k) => {
    const v = Number(store.get(k) ?? 0) - 1;
    store.set(k, String(v));
    return v;
  },
};
const published: RelayMessage[] = [];
const deps = (): MetaLeadDeps => ({ prisma: app, encryptionKey: KEY, fetch: fakeMetaLeadsRead(fake), publish: async (m) => void published.push(m) });

function seal(plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", Buffer.from(KEY, "base64"), iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
let lg = 0;
function formFilled(fields: Record<string, string>, over: Partial<FakeMetaLead> = {}): MetaLeadJob {
  const id = `8${Date.now()}${++lg}`;
  const lead: FakeMetaLead = { id, pageId, formId: "900000000000001", created_time: "2026-12-01T10:00:00+0000", field_data: Object.entries(fields).map(([name, v]) => ({ name, values: [v] })), ...over };
  store.set(`${P}lead:${id}`, JSON.stringify(lead));
  return { tenantId, pageId, leadgenId: id, formId: "900000000000001", createdTime: 1 };
}

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 8 });
  store.set(`${P}token:${pageToken}`, JSON.stringify({ kind: "page", pageId }));
  await admin.metaLeadPage.deleteMany({ where: { tenantId } });
  await admin.metaLeadPage.create({ data: { tenantId, pageId, pageName: "Glow on Facebook" } });
  const data = { configEnc: seal(JSON.stringify({ pageId, pageToken })), status: "connected", deletedAt: null };
  await admin.integration.upsert({ where: { tenantId_provider: { tenantId, provider: "meta_leads" } }, create: { tenantId, provider: "meta_leads", ...data }, update: data });
});
afterAll(async () => {
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});
beforeEach(() => {
  published.length = 0;
});

describe("ingestMetaLead", () => {
  it("saves the lead in the first open stage, source facebook, phone in E.164, the rest as notes; tells the heads", async () => {
    const job = formFilled({ full_name: "Neha Kapoor", email: "Neha@Example.test", phone_number: "+91 98111 22334", "which_service?": "Bridal makeup" });
    const out = await ingestMetaLead(deps(), job);
    expect(out.outcome).toBe("created");
    const id = (out as { leadId: string }).leadId;
    const lead = await admin.lead.findUniqueOrThrow({ where: { id }, include: { stage: true } });
    expect(lead).toMatchObject({ tenantId, name: "Neha Kapoor", email: "neha@example.test", phoneE164: "+919811122334", source: "facebook", metaLeadgenId: job.leadgenId, metaPageId: pageId, metaFormId: "900000000000001" });
    expect(lead.notes).toBe("which service?: Bridal makeup");
    expect(lead.stage?.kind).toBe("open");
    expect(lead.createdAt.toISOString()).toBe("2026-12-01T10:00:00.000Z");
    const notices = await admin.inAppNotification.findMany({ where: { tenantId, link: `/deals/${id}` } });
    expect(notices.length).toBeGreaterThanOrEqual(1);
    expect(notices.every((n) => n.type === "lead_new")).toBe(true);
    expect((out as { notified: number }).notified).toBe(notices.length);
    const audit = await admin.auditLog.findFirstOrThrow({ where: { tenantId, entityId: id } });
    expect(audit).toMatchObject({ action: "lead.create", userId: null });
    expect(published.map((m) => m.event)).toEqual(["leads.changed", "activity.changed"]);
  });

  it("the same leadgen id again, or twice at once, is one lead", async () => {
    const job = formFilled({ full_name: "Twice" });
    const [a, b] = await Promise.all([ingestMetaLead(deps(), job), ingestMetaLead(deps(), job)]);
    expect([a.outcome, b.outcome].sort()).toEqual(["created", "duplicate"]);
    const again = await ingestMetaLead(deps(), job);
    expect(again.outcome).toBe("duplicate");
    expect(await admin.lead.count({ where: { tenantId, metaLeadgenId: job.leadgenId } })).toBe(1);
  });

  it("a temporary Graph failure throws (to be tried again); the next try saves it", async () => {
    const job = formFilled({ full_name: "Retry Me" });
    store.set(`${P}fail:${job.leadgenId}`, "1");
    await expect(ingestMetaLead(deps(), job)).rejects.toMatchObject({ retryable: true });
    expect(await admin.lead.count({ where: { tenantId, metaLeadgenId: job.leadgenId } })).toBe(0);
    expect((await ingestMetaLead(deps(), job)).outcome).toBe("created");
  });

  it("a Page that isn't the salon's connected one is skipped", async () => {
    const job = { ...formFilled({ full_name: "Elsewhere" }), pageId: "4242" };
    expect((await ingestMetaLead(deps(), job)).outcome).toBe("not_connected");
    expect(await admin.lead.count({ where: { tenantId, metaLeadgenId: job.leadgenId } })).toBe(0);
  });

  it("a token Meta refuses marks the integration error, audited, and tells the dashboards", async () => {
    const job = formFilled({ full_name: "Too Late" });
    store.set(`${P}expired:${pageId}`, "1");
    try {
      expect((await ingestMetaLead(deps(), job)).outcome).toBe("token_expired");
      const row = await admin.integration.findFirstOrThrow({ where: { tenantId, provider: "meta_leads" } });
      expect(row.status).toBe("error");
      expect(await admin.auditLog.count({ where: { tenantId, action: "meta_leads.token_expired" } })).toBeGreaterThanOrEqual(1);
      expect(published).toEqual([{ tenantId, event: "settings.changed", payload: { area: "integrations" } }]);
      expect(await admin.lead.count({ where: { tenantId, metaLeadgenId: job.leadgenId } })).toBe(0);
    } finally {
      store.delete(`${P}expired:${pageId}`);
      await admin.integration.updateMany({ where: { tenantId, provider: "meta_leads" }, data: { status: "connected" } });
    }
  });

  it("a permission Meta refuses (code 200) marks the integration error with its reason and ends the job: no retries (Phase 14 review)", async () => {
    // The fake answers code 200 "Requires leads_retrieval permission" for a lead on another Page than the token's.
    const job = formFilled({ full_name: "No Permission" }, { pageId: "777000" });
    try {
      // Returned, not thrown: BullMQ marks the job complete, so it is not tried again.
      expect(await ingestMetaLead(deps(), job)).toEqual({ outcome: "permission_denied" });
      const row = await admin.integration.findFirstOrThrow({ where: { tenantId, provider: "meta_leads" } });
      expect(row.status).toBe("error");
      expect(await admin.auditLog.count({ where: { tenantId, action: "meta_leads.permission_denied" } })).toBeGreaterThanOrEqual(1);
      expect(published).toEqual([{ tenantId, event: "settings.changed", payload: { area: "integrations" } }]);
      expect(await admin.lead.count({ where: { tenantId, metaLeadgenId: job.leadgenId } })).toBe(0);
    } finally {
      await admin.integration.updateMany({ where: { tenantId, provider: "meta_leads" }, data: { status: "connected" } });
    }
  });

  it("an error Meta says won't work again is thrown as UnrecoverableError (BullMQ stops retrying)", async () => {
    const job = { ...formFilled({ full_name: "Gone" }), leadgenId: `9${Date.now()}` }; // no such lead: code 100
    const err = await ingestMetaLead(deps(), job).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnrecoverableError);
  });

  it("with the crm module off the lead is not stored and nobody is told; the job completes (Phase 14 review)", async () => {
    const before = await admin.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { enabledModules: true } });
    await admin.tenant.update({ where: { id: tenantId }, data: { enabledModules: before.enabledModules.filter((m) => m !== "crm") } });
    const logs: string[] = [];
    try {
      const job = formFilled({ full_name: "Crm Off" });
      expect(await ingestMetaLead({ ...deps(), log: (m) => void logs.push(m) }, job)).toEqual({ outcome: "crm_off" });
      expect(await admin.lead.count({ where: { tenantId, metaLeadgenId: job.leadgenId } })).toBe(0);
      expect(await admin.inAppNotification.count({ where: { tenantId, type: "lead_new", title: { contains: "Crm Off" } } })).toBe(0);
      expect(published).toEqual([]);
      expect(logs.join("\n")).toMatch(/crm module off/);
    } finally {
      await admin.tenant.update({ where: { id: tenantId }, data: { enabledModules: before.enabledModules } });
    }
  });

  it("a disconnected integration is skipped", async () => {
    await admin.integration.updateMany({ where: { tenantId, provider: "meta_leads" }, data: { status: "disconnected" } });
    try {
      expect((await ingestMetaLead(deps(), formFilled({ full_name: "Off" }))).outcome).toBe("not_connected");
    } finally {
      await admin.integration.updateMany({ where: { tenantId, provider: "meta_leads" }, data: { status: "connected" } });
    }
  });
});

describe("Graph answers", () => {
  it("reads field_data, joining several values", async () => {
    const f = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ id: "1", created_time: "x", form_id: "2", field_data: [{ name: "a", values: ["x", "y"] }, { name: 5 }] }) });
    const r = await fetchMetaLead(f as never, "t", "1");
    expect(r).toEqual({ id: "1", createdTime: "x", formId: "2", fields: [{ name: "a", value: "x, y" }] });
  });
  it("classifies errors: expired tokens, temporary failures, the rest", () => {
    expect(metaError(400, { error: { code: 190, error_subcode: 463 } })).toBeInstanceOf(MetaTokenExpired);
    expect(metaError(400, { error: { code: 100, error_subcode: 467 } })).toBeInstanceOf(MetaTokenExpired);
    expect(metaError(400, { error: { code: 2 } })).toMatchObject({ retryable: true });
    expect(metaError(429, null)).toMatchObject({ retryable: true });
    expect(metaError(400, { error: { code: 100 } })).toMatchObject({ retryable: false });
  });
  it("classifies permission errors: code 10 and 200-299 (Phase 14 review)", () => {
    for (const code of [10, 200, 230, 299]) expect(metaError(400, { error: { code } })).toBeInstanceOf(MetaPermissionDenied);
    expect(metaError(400, { error: { code: 300 } })).not.toBeInstanceOf(MetaPermissionDenied);
  });
  it("names a lead from first and last name, else the email or phone; drops a bad email", () => {
    expect(leadFromFields([{ name: "first_name", value: "A" }, { name: "last_name", value: "B" }]).name).toBe("A B");
    expect(leadFromFields([{ name: "email", value: "x@y.co" }])).toMatchObject({ name: "x@y.co", email: "x@y.co" });
    expect(leadFromFields([{ name: "email", value: "nope" }])).toMatchObject({ name: "nope", email: null });
    expect(leadFromFields([]).name).toBe("Facebook lead");
  });
  it("keeps a phone it can't read as no E.164", () => {
    expect(leadPhoneE164("098111 22334", "IN")).toBe("+919811122334");
    expect(leadPhoneE164("call me", "IN")).toBeNull();
    expect(leadPhoneE164(null, "IN")).toBeNull();
  });
});

describe("backfillLeadPhones (Phase 14 review)", () => {
  it("fills phone_e164 for old leads from the salon's country, in batches; a number it can't read stays null; again is a no-op", async () => {
    const urban = DEMO.urban.id; // country CA
    const old = await admin.lead.create({ data: { tenantId: urban, name: "Old Lead", phone: "416-555-0100", source: "manual" } });
    const glowOld = await admin.lead.create({ data: { tenantId, name: "Old Glow", phone: "098111 22335", source: "manual" } });
    const junk = await admin.lead.create({ data: { tenantId: urban, name: "Junk", phone: "call me", source: "manual" } });
    const r = await backfillLeadPhones(app, 2);
    expect(r.filled).toBeGreaterThanOrEqual(2);
    expect((await admin.lead.findUniqueOrThrow({ where: { id: old.id } })).phoneE164).toBe("+14165550100");
    expect((await admin.lead.findUniqueOrThrow({ where: { id: glowOld.id } })).phoneE164).toBe("+919811122335");
    expect((await admin.lead.findUniqueOrThrow({ where: { id: junk.id } })).phoneE164).toBeNull();
    const again = await backfillLeadPhones(app, 2);
    expect(again.filled).toBe(0);
  });
});
