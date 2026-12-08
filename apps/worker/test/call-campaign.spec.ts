// Phase 13 voice campaigns in voice.dial (the campaign dialer): a campaign's calls (reason CAMPAIGN, source campaign,
// campaign_id set, as the API's CampaignsService queues them) go out under the dialler's rules unchanged: the salon's
// lines (VOICE_TENANT_CONCURRENCY), 09:00–21:00 in the salon's zone, consent and DND checked again when dialled.
import type { Fetch } from "@salon/channels";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { type DialDeps, dialDue, fakeTwilioCalls } from "../src/voice/dial";

const NUMBER = "+15145550971";
/** 12:00 in Kolkata (Glow's zone). */
const NOON = new Date("2026-12-08T06:30:00Z");
/** 21:30 in Kolkata: outside calling hours. */
const LATE = new Date("2026-12-08T16:00:00Z");
/** 09:00 in Kolkata the next day. */
const NEXT_NINE = new Date("2026-12-09T03:30:00Z");
const N = 5;
const LINES = 2;
/** Review item 2: promotional calls (a campaign's) use at most max(1, lines − 1) lines; the last is kept for service calls. */
const PROMO_LINES = Math.max(1, LINES - 1);
/** Saturday 2026-12-12 in Kolkata: 09:30, 10:00, 18:30; and Sunday 10:00. */
const SAT_0930 = new Date("2026-12-12T04:00:00Z");
const SAT_1000 = new Date("2026-12-12T04:30:00Z");
const SAT_1830 = new Date("2026-12-12T13:00:00Z");
const SUN_1000 = new Date("2026-12-13T04:30:00Z");

let admin: PrismaClient;
let app: PrismaClient;
let requests: Array<{ url: string; body: string; method?: string }>;
let fetchImpl: Fetch;
const made = { clients: [] as string[], agent: "", number: "", campaign: "" };

const deps = (now: Date): DialDeps => ({
  prisma: app,
  fetch: fetchImpl,
  now: () => now,
  env: { VOICE_PUBLIC_URL: "https://voice.salon.test", TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "tok", TWILIO_MACHINE_DETECTION: "DetectMessageEnd", TWILIO_MACHINE_DETECTION_TIMEOUT: 30, VOICE_TENANT_CONCURRENCY: LINES },
});
const rows = () => admin.outboundCall.findMany({ where: { campaignId: made.campaign }, orderBy: { scheduledAt: "asc" } });

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 8 });
  made.agent = (await admin.agent.create({ data: { tenantId: DEMO.glow.id, name: "Campaign dialler", status: "live" } })).id;
  made.number = (await admin.phoneNumber.create({ data: { tenantId: DEMO.glow.id, provider: "twilio", e164: NUMBER, agentId: made.agent } })).id;
  made.campaign = (await admin.campaign.create({ data: { tenantId: DEMO.glow.id, name: "CC open day", channel: "voice", toEveryone: true, body: "Invite them to the open day.", status: "sent" } })).id;
  for (let i = 0; i < N + 2; i++) {
    const c = await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: `CC ${i}`, phoneE164: `+91980000970${i}`, optInMarketing: i < N + 1 } });
    made.clients.push(c.id);
  }
});
afterAll(async () => {
  await admin.outboundCall.deleteMany({ where: { clientId: { in: made.clients } } });
  await admin.call.deleteMany({ where: { fromE164: NUMBER } });
  await admin.dndCache.deleteMany({ where: { e164: "+919800009705" } });
  await admin.campaign.deleteMany({ where: { id: made.campaign } });
  await admin.phoneNumber.deleteMany({ where: { id: made.number } });
  await admin.agent.deleteMany({ where: { id: made.agent } });
  await admin.client.deleteMany({ where: { id: { in: made.clients } } });
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});
beforeEach(async () => {
  requests = [];
  fetchImpl = fakeTwilioCalls((r) => requests.push(r));
  // Only this salon's own rows: nothing else holds its lines.
  await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
  for (const [i, clientId] of made.clients.slice(0, N).entries())
    await admin.outboundCall.create({
      data: { tenantId: DEMO.glow.id, clientId, reason: "CAMPAIGN", source: "campaign", campaignId: made.campaign, dedupeKey: `campaign:${made.campaign}:${clientId}`, scheduledAt: new Date(NOON.getTime() - (N - i) * 1000) },
    });
});

describe("a voice campaign's calls", () => {
  it(`${N} clients and ${LINES} lines: ${PROMO_LINES} at a time (review item 2), the rest as a line frees up, oldest first`, async () => {
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: PROMO_LINES, skipped: 0 });
    let r = await rows();
    expect(r.filter((o) => o.status === "dialing").map((o) => o.clientId)).toEqual(made.clients.slice(0, PROMO_LINES));
    expect(r.filter((o) => o.status === "pending")).toHaveLength(N - PROMO_LINES);
    expect(requests.filter((q) => q.method !== "GET")).toHaveLength(PROMO_LINES);
    // Its line busy: nothing more for the campaign, though a line is free (kept for service calls).
    expect(await dialDue(deps(new Date(NOON.getTime() + 60_000)))).toMatchObject({ dialled: 0 });
    // Answered and done: the next one, each time.
    let at = NOON.getTime() + 60_000;
    for (let i = PROMO_LINES; i < N; i += PROMO_LINES) {
      await admin.outboundCall.updateMany({ where: { campaignId: made.campaign, status: "dialing" }, data: { status: "completed" } });
      at += 60_000;
      expect(await dialDue(deps(new Date(at)))).toMatchObject({ dialled: Math.min(PROMO_LINES, N - i) });
    }
    // One in progress still holds the campaign's line.
    await admin.outboundCall.updateMany({ where: { campaignId: made.campaign, status: "dialing" }, data: { status: "in_progress" } });
    r = await rows();
    expect(r.filter((o) => o.status === "pending")).toHaveLength(0);
    expect(new Set(requests.filter((q) => q.method !== "GET").map((q) => new URLSearchParams(q.body).get("To"))).size).toBe(N);
    for (const q of requests.filter((x) => x.method !== "GET")) expect(new URLSearchParams(q.body).get("From")).toBe(NUMBER);
  });

  it("outside 09:00–21:00 in the salon's zone nothing is dialled: each waits for the next 09:00", async () => {
    expect(await dialDue(deps(LATE))).toMatchObject({ dialled: 0, rescheduled: N });
    for (const o of await rows()) expect(o).toMatchObject({ status: "pending", attempts: 0, scheduledAt: NEXT_NINE, statusReason: "Outside calling hours (09:00–21:00)" });
    expect(requests).toHaveLength(0);
    expect(await dialDue(deps(NEXT_NINE))).toMatchObject({ dialled: PROMO_LINES });
  });

  it("consent and DND are checked again when dialled: an unsubscribe or a DND number since the campaign went out is skipped", async () => {
    await admin.client.update({ where: { id: made.clients[0] }, data: { optInMarketing: false, marketingUnsubscribedAt: new Date("2026-12-01T00:00:00Z") } });
    await admin.dndCache.upsert({ where: { e164: "+919800009701" }, create: { e164: "+919800009701", isDnd: true, checkedAt: new Date() }, update: { isDnd: true } });
    try {
      expect(await dialDue(deps(NOON))).toMatchObject({ dialled: PROMO_LINES, skipped: 2 });
      const r = await rows();
      expect(r.find((o) => o.clientId === made.clients[0])).toMatchObject({ status: "skipped", statusReason: "The client unsubscribed", callId: null });
      expect(r.find((o) => o.clientId === made.clients[1])).toMatchObject({ status: "skipped", statusReason: "The number is on the do-not-call registry (DND)", callId: null });
    } finally {
      await admin.client.update({ where: { id: made.clients[0] }, data: { optInMarketing: true, marketingUnsubscribedAt: null } });
      await admin.dndCache.deleteMany({ where: { e164: "+919800009701" } });
    }
  });

  it("review item 2: a 20-call campaign doesn't hold up a service call queued after it: it goes on the next run", async () => {
    // 15 more campaign calls (20 in all), all due before the feedback call.
    const extra: string[] = [];
    try {
      for (let i = 0; i < 15; i++) {
        const c = await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: `CC x${i}`, phoneE164: `+9198000098${String(i).padStart(2, "0")}`, optInMarketing: true } });
        extra.push(c.id);
        await admin.outboundCall.create({ data: { tenantId: DEMO.glow.id, clientId: c.id, reason: "CAMPAIGN", source: "campaign", campaignId: made.campaign, dedupeKey: `campaign:${made.campaign}:${c.id}`, scheduledAt: new Date(NOON.getTime() - 60_000 + i) } });
      }
      expect(await dialDue(deps(NOON))).toMatchObject({ dialled: PROMO_LINES });
      const fb = await admin.outboundCall.create({ data: { tenantId: DEMO.glow.id, clientId: made.clients[N + 1]!, reason: "FEEDBACK", scheduledAt: new Date(NOON.getTime() + 30_000) } });
      // The next run: the feedback call, on the line the campaign can't use, ahead of 19 older campaign calls.
      expect(await dialDue(deps(new Date(NOON.getTime() + 60_000)))).toMatchObject({ dialled: 1 });
      expect(await admin.outboundCall.findUnique({ where: { id: fb.id } })).toMatchObject({ status: "dialing" });
      expect(await admin.outboundCall.count({ where: { campaignId: made.campaign, status: "pending" } })).toBe(20 - PROMO_LINES);
      // Both lines busy: a second service call waits, first in line once one frees up.
      const fb2 = await admin.outboundCall.create({ data: { tenantId: DEMO.glow.id, clientId: made.clients[N]!, reason: "FEEDBACK", scheduledAt: new Date(NOON.getTime() + 90_000) } });
      expect(await dialDue(deps(new Date(NOON.getTime() + 120_000)))).toMatchObject({ dialled: 0 });
      await admin.outboundCall.updateMany({ where: { campaignId: made.campaign, status: "dialing" }, data: { status: "completed" } });
      expect(await dialDue(deps(new Date(NOON.getTime() + 180_000)))).toMatchObject({ dialled: 1 });
      expect(await admin.outboundCall.findUnique({ where: { id: fb2.id } })).toMatchObject({ status: "dialing" });
    } finally {
      await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
      await admin.client.deleteMany({ where: { id: { in: extra } } });
    }
  });

  it("review item 1: a deleted campaign's call isn't dialled", async () => {
    await admin.campaign.update({ where: { id: made.campaign }, data: { deletedAt: new Date() } });
    try {
      expect(await dialDue(deps(NOON))).toMatchObject({ dialled: 0, skipped: N });
      for (const o of await rows()) expect(o).toMatchObject({ status: "skipped", statusReason: "The campaign was deleted" });
      expect(requests).toHaveLength(0);
    } finally {
      await admin.campaign.update({ where: { id: made.campaign }, data: { deletedAt: null } });
    }
  });

  describe("review item 5: a Canadian salon (the stricter reading, to be confirmed with the user)", () => {
    beforeEach(() => admin.tenant.update({ where: { id: DEMO.glow.id }, data: { country: "CA" } }));
    afterEach(() => admin.tenant.update({ where: { id: DEMO.glow.id }, data: { country: "IN" } }));

    it("calls for a campaign only clients who opted in: a visit in the last two years isn't enough", async () => {
      await admin.client.update({ where: { id: made.clients[0] }, data: { optInMarketing: false, lastVisitAt: new Date("2026-11-01T00:00:00Z") } });
      try {
        expect(await dialDue(deps(NOON))).toMatchObject({ dialled: PROMO_LINES, skipped: 1 });
        expect((await rows()).find((o) => o.clientId === made.clients[0])).toMatchObject({ status: "skipped", statusReason: "No express consent to marketing calls (Canada: a past visit isn't enough)" });
      } finally {
        await admin.client.update({ where: { id: made.clients[0] }, data: { optInMarketing: true, lastVisitAt: null } });
      }
    });

    it("on a weekend a campaign calls only 10:00–18:00; a service call keeps 09:00–21:00", async () => {
      const fb = await admin.outboundCall.create({ data: { tenantId: DEMO.glow.id, clientId: made.clients[N + 1]!, reason: "FEEDBACK", scheduledAt: new Date(SAT_0930.getTime() - 1000) } });
      expect(await dialDue(deps(SAT_0930))).toMatchObject({ dialled: 1, rescheduled: N });
      expect(await admin.outboundCall.findUnique({ where: { id: fb.id } })).toMatchObject({ status: "dialing" });
      for (const o of await rows()) expect(o).toMatchObject({ status: "pending", scheduledAt: SAT_1000, statusReason: "Outside calling hours (10:00–18:00)" });
      expect(await dialDue(deps(SAT_1000))).toMatchObject({ dialled: PROMO_LINES });
      // 18:30 on Saturday: the rest wait for Sunday 10:00.
      expect(await dialDue(deps(SAT_1830))).toMatchObject({ dialled: 0, rescheduled: N - PROMO_LINES });
      for (const o of (await rows()).filter((x) => x.status === "pending")) expect(o.scheduledAt).toEqual(SUN_1000);
    });

    it("a weekday keeps 09:00–21:00", async () => {
      expect(await dialDue(deps(NEXT_NINE))).toMatchObject({ dialled: PROMO_LINES, rescheduled: 0 });
    });
  });

  it("India on a weekend: 09:00–21:00 as on any day", async () => {
    expect(await dialDue(deps(SAT_0930))).toMatchObject({ dialled: PROMO_LINES, rescheduled: 0 });
  });
});
