// QA edge cases for a voice campaign's calls in voice.dial, between the API queueing them and the dialler placing
// them: the line going away (the calls wait, then give up after 24 hours), the campaign deleted, the client unsubscribing / deleted / losing the number, and the
// two-year line of implied consent as the dialler reads it.
import type { Fetch } from "@salon/channels";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { type DialDeps, dialDue, fakeTwilioCalls } from "../src/voice/dial";
import { impliedSince } from "../src/voice/consent";

const NUMBER = "+15145550981";
/** 12:00 in Kolkata (Glow's zone). */
const NOON = new Date("2026-12-08T06:30:00Z");
const DAY = 86_400_000;
const HOUR = 3_600_000;

let admin: PrismaClient;
let app: PrismaClient;
let requests: Array<{ url: string; body: string; method?: string }>;
let fetchImpl: Fetch;
const made = { clients: [] as string[], agent: "", number: "", campaign: "" };
/** The salon's other numbers' statuses, put back after a test that takes them away. */
let others: Array<{ id: string; status: string }> = [];

const deps = (now: Date): DialDeps => ({
  prisma: app,
  fetch: fetchImpl,
  now: () => now,
  env: { VOICE_PUBLIC_URL: "https://voice.salon.test", TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "tok", TWILIO_MACHINE_DETECTION: "DetectMessageEnd", TWILIO_MACHINE_DETECTION_TIMEOUT: 30, VOICE_TENANT_CONCURRENCY: 10 },
});
const rows = () => admin.outboundCall.findMany({ where: { campaignId: made.campaign }, orderBy: { scheduledAt: "asc" } });
const row = async (i: number) => (await rows()).find((o) => o.clientId === made.clients[i])!;
const placed = () => requests.filter((q) => q.method !== "GET");
const N = 4;

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 8 });
  made.agent = (await admin.agent.create({ data: { tenantId: DEMO.glow.id, name: "Edge dialler", status: "live" } })).id;
  made.number = (await admin.phoneNumber.create({ data: { tenantId: DEMO.glow.id, provider: "twilio", e164: NUMBER, agentId: made.agent } })).id;
  made.campaign = (await admin.campaign.create({ data: { tenantId: DEMO.glow.id, name: "CE open day", channel: "voice", toEveryone: true, body: "Invite them to the open day.", status: "sent" } })).id;
  for (let i = 0; i < N; i++) {
    const c = await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: `CE ${i}`, phoneE164: `+91980000980${i}`, optInMarketing: true } });
    made.clients.push(c.id);
  }
});
afterAll(async () => {
  await admin.outboundCall.deleteMany({ where: { clientId: { in: made.clients } } });
  await admin.call.deleteMany({ where: { fromE164: NUMBER } });
  await admin.campaign.deleteMany({ where: { id: made.campaign } });
  await admin.phoneNumber.deleteMany({ where: { id: made.number } });
  await admin.agent.deleteMany({ where: { id: made.agent } });
  await admin.client.deleteMany({ where: { id: { in: made.clients } } });
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});
beforeEach(async () => {
  requests = [];
  fetchImpl = fakeTwilioCalls((r) => requests.push(r));
  await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id } });
  await admin.client.updateMany({ where: { id: { in: made.clients } }, data: { optInMarketing: true, optInSms: false, marketingUnsubscribedAt: null, lastVisitAt: null, deletedAt: null } });
  for (const [i, id] of made.clients.entries()) await admin.client.update({ where: { id }, data: { phoneE164: `+91980000980${i}` } });
  await admin.campaign.update({ where: { id: made.campaign }, data: { deletedAt: null } });
  await admin.agent.update({ where: { id: made.agent }, data: { status: "live" } });
  await admin.phoneNumber.update({ where: { id: made.number }, data: { status: "active" } });
  // As the API queues them at send time.
  for (const [i, clientId] of made.clients.entries())
    await admin.outboundCall.create({
      data: { tenantId: DEMO.glow.id, clientId, reason: "CAMPAIGN", source: "campaign", campaignId: made.campaign, dedupeKey: `campaign:${made.campaign}:${clientId}`, scheduledAt: new Date(NOON.getTime() - (N - i) * 1000) },
    });
});
afterEach(async () => {
  for (const o of others) await admin.phoneNumber.update({ where: { id: o.id }, data: { status: o.status as never } });
  others = [];
});

/** Only this test's number may place calls (the seed's numbers taken out of service for the test). */
async function onlyOurNumber() {
  const theirs = await admin.phoneNumber.findMany({ where: { tenantId: DEMO.glow.id, id: { not: made.number } }, select: { id: true, status: true } });
  others = theirs.map((n) => ({ id: n.id, status: n.status as string }));
  await admin.phoneNumber.updateMany({ where: { id: { in: theirs.map((n) => n.id) } }, data: { status: "inactive" } });
}

describe("between send and dial: the line", () => {
  it("the number deactivated: the campaign's calls wait an hour at a time (not skipped, not dialled) and go once it's back", async () => {
    await onlyOurNumber();
    await admin.phoneNumber.update({ where: { id: made.number }, data: { status: "inactive" } });
    const due = new Map((await rows()).map((o) => [o.id, o.scheduledAt.getTime()]));
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: 0, skipped: 0, rescheduled: N });
    for (const o of await rows()) {
      expect(o).toMatchObject({ status: "pending", attempts: 0, callId: null, statusReason: "No Twilio number with a live AI agent", scheduledAt: new Date(NOON.getTime() + HOUR) });
      expect(o.noLineSince?.getTime()).toBe(due.get(o.id));
    }
    expect(placed()).toHaveLength(0);
    // Back an hour later: all dialled, the wait cleared.
    await admin.phoneNumber.update({ where: { id: made.number }, data: { status: "active" } });
    expect(await dialDue(deps(new Date(NOON.getTime() + HOUR)))).toMatchObject({ dialled: N, skipped: 0 });
    for (const o of await rows()) expect(o).toMatchObject({ status: "dialing", noLineSince: null, statusReason: null });
  });

  it("the agent paused: the calls wait, and are skipped once they have waited 24 hours without a line", async () => {
    await onlyOurNumber();
    await admin.agent.update({ where: { id: made.agent }, data: { status: "paused" } });
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: 0, skipped: 0, rescheduled: N });
    // 23 hours on (13:00 the next day minus an hour, in calling hours): still waiting.
    expect(await dialDue(deps(new Date(NOON.getTime() + 23 * HOUR)))).toMatchObject({ dialled: 0, skipped: 0, rescheduled: N });
    expect((await rows()).every((o) => o.status === "pending")).toBe(true);
    // 24 hours after first due without one: given up.
    expect(await dialDue(deps(new Date(NOON.getTime() + 24 * HOUR)))).toMatchObject({ dialled: 0, skipped: N });
    for (const o of await rows()) expect(o).toMatchObject({ status: "skipped", statusReason: "No Twilio number with a live AI agent", callId: null });
    expect(placed()).toHaveLength(0);
  });
});

describe("between send and dial: the campaign", () => {
  it("deleted after it went out: its pending calls are skipped, not dialled", async () => {
    await admin.campaign.update({ where: { id: made.campaign }, data: { deletedAt: new Date() } });
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: 0, skipped: N });
    for (const o of await rows()) expect(o).toMatchObject({ status: "skipped", statusReason: "The campaign was deleted", callId: null });
    expect(placed()).toHaveLength(0);
  });
});

describe("between send and dial: the client", () => {
  it("unsubscribed (as the unsubscribe link does it), with express or implied consent before: skipped, not dialled", async () => {
    await admin.client.update({ where: { id: made.clients[1] }, data: { optInMarketing: false, lastVisitAt: new Date(NOON.getTime() - 30 * DAY) } });
    for (const i of [0, 1])
      await admin.client.update({ where: { id: made.clients[i] }, data: { optInMarketing: false, optInEmail: false, optInSms: false, optInWhatsapp: false, marketingUnsubscribedAt: new Date(NOON.getTime() - 60_000) } });
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: N - 2, skipped: 2 });
    for (const i of [0, 1]) expect(await row(i)).toMatchObject({ status: "skipped", statusReason: "The client unsubscribed", callId: null });
    const to = placed().map((q) => new URLSearchParams(q.body).get("To"));
    expect(to).not.toContain("+919800009800");
    expect(to).not.toContain("+919800009801");
  });

  it("an SMS-only opt-in doesn't count for the call", async () => {
    await admin.client.update({ where: { id: made.clients[0] }, data: { optInMarketing: false, optInSms: true } });
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: N - 1, skipped: 1 });
    expect(await row(0)).toMatchObject({ status: "skipped", statusReason: expect.stringMatching(/^No consent to marketing/) });
  });

  it("implied consent at the two-year line: on the line (00:00 UTC, two years back) dialled; a millisecond or a day before skipped", async () => {
    const line = impliedSince(NOON.getTime());
    expect(line.toISOString()).toBe("2024-12-08T00:00:00.000Z");
    const at = [line, new Date(line.getTime() - 1), new Date(line.getTime() - DAY), new Date(line.getTime() + DAY)];
    for (const [i, d] of at.entries()) await admin.client.update({ where: { id: made.clients[i] }, data: { optInMarketing: false, lastVisitAt: d } });
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: 2, skipped: 2 });
    expect((await row(0)).status).toBe("dialing");
    expect((await row(1)).status).toBe("skipped");
    expect((await row(2)).status).toBe("skipped");
    expect((await row(3)).status).toBe("dialing");
  });

  it("deleted, or the number cleared or not E.164: skipped as having no phone number", async () => {
    await admin.client.update({ where: { id: made.clients[0] }, data: { deletedAt: new Date() } });
    await admin.client.update({ where: { id: made.clients[1] }, data: { phoneE164: null } });
    await admin.client.update({ where: { id: made.clients[2] }, data: { phoneE164: "09800009802" } });
    expect(await dialDue(deps(NOON))).toMatchObject({ dialled: 1, skipped: 3 });
    for (const i of [0, 1, 2]) expect(await row(i)).toMatchObject({ status: "skipped", statusReason: "The client has no phone number", callId: null });
    expect(placed().map((q) => new URLSearchParams(q.body).get("To"))).toEqual(["+919800009803"]);
  });
});
