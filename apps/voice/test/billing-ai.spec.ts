// Phase 16 (Dev A), billing review item 12: the AI receptionist answers only for a salon in good standing (trial,
// active, past due). A read-only salon's calls take its no-AI path (here an AI-only number: "unable to take your call";
// a number with a forward rings the salon), as with the AI switched off.
import { randomUUID } from "node:crypto";
import { createPrisma, type PrismaClient, withTenant } from "@salon/db";
import { Redis } from "ioredis";
import { aiServes, IncomingCalls } from "../src/calls/incoming-calls";
import { redisStreamTokens } from "../src/calls/stream-tokens";
import { RecordedVoiceJobs } from "../src/calls/voice-jobs";
import { unavailableTwiml } from "../src/telephony/twiml";

let admin: PrismaClient;
let app: PrismaClient;
let redis: Redis;
const tenant = randomUUID();
const NUMBER = `+1514555${String(Math.floor(Math.random() * 9000) + 1000)}`;
let sid = 0;

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 2 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 2 });
  redis = new Redis(process.env.TEST_REDIS_URL!);
  await admin.$executeRaw`INSERT INTO tenants (id, name, slug, status) VALUES (${tenant}::uuid, 'AI billing', ${`ai-billing-${tenant}`}, 'active')`;
  const agent = await admin.agent.create({ data: { tenantId: tenant, name: "Receptionist", status: "live" } });
  await admin.phoneNumber.create({ data: { tenantId: tenant, provider: "twilio", e164: NUMBER, agentId: agent.id, mode: "ai_always" } });
});
afterAll(async () => {
  await admin.call.deleteMany({ where: { tenantId: tenant } });
  await admin.phoneNumber.deleteMany({ where: { tenantId: tenant } });
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
  redis.disconnect();
});

const calls = () =>
  new IncomingCalls({ prisma: app, tokens: redisStreamTokens(redis), publicBaseUrl: "https://voice.salon.test", twilioAuthToken: "t", exotelSecret: "x", starter: async () => ({ media: () => undefined, stop: async () => undefined }), jobs: new RecordedVoiceJobs(), routingCacheTtlMs: 0 });
const ring = () => calls().answer("twilio", { CallSid: `CA_billing_${tenant.slice(0, 8)}_${++sid}`, From: "+14165550999", To: NUMBER, Direction: "inbound" });
const setStatus = (s: string) => admin.$executeRawUnsafe(`UPDATE tenants SET status = '${s}' WHERE id = '${tenant}'`);

describe("the AI and the salon's billing state", () => {
  it("answers while active, trial or past due; not while read-only (the no-AI path), nor suspended", async () => {
    for (const s of ["active", "trial", "past_due"]) {
      await setStatus(s);
      expect(await withTenant(app, tenant, (tx) => aiServes(tx, tenant))).toBe(true);
      expect(await ring()).not.toBe(unavailableTwiml());
    }
    for (const s of ["read_only", "suspended"]) {
      await setStatus(s);
      expect(await withTenant(app, tenant, (tx) => aiServes(tx, tenant))).toBe(false);
      expect(await ring()).toBe(unavailableTwiml());
    }
  });
});
