// Phase 16 (Dev A): voice.dial spends the plan's AI call minutes: a salon whose plan has none (Solo, Team) or whose
// minutes this month are used up has its queued calls skipped with the reason; the trial (Pro/AI) calls.
import { randomUUID } from "node:crypto";
import { createPrisma, type PrismaClient } from "@salon/db";
import { type DialDeps, dialDue, fakeTwilioCalls } from "../src/voice/dial";

let admin: PrismaClient;
let app: PrismaClient;
const tenantId = randomUUID();
const NUMBER = `+1514555${String(Math.floor(Math.random() * 9000) + 1000)}`;
let clientId: string;
// 12:00 in Kolkata (UTC+5:30), inside the calling hours.
const noon = new Date("2026-12-08T06:30:00Z");
const deps = (): DialDeps => ({
  prisma: app,
  fetch: fakeTwilioCalls(() => undefined),
  now: () => noon,
  env: { VOICE_PUBLIC_URL: "https://voice.salon.test", TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "tok", TWILIO_MACHINE_DETECTION: "Enable", TWILIO_MACHINE_DETECTION_TIMEOUT: 3, VOICE_TENANT_CONCURRENCY: 2 },
});

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 4 });
  await admin.$executeRaw`INSERT INTO tenants (id, name, slug, country, currency, timezone, status) VALUES (${tenantId}::uuid, 'Dial plan', ${`dial-${tenantId}`}, 'IN', 'INR', 'Asia/Kolkata', 'active')`;
  await admin.$executeRaw`INSERT INTO branches (tenant_id, name, is_default, timezone) VALUES (${tenantId}::uuid, 'Main', true, 'Asia/Kolkata')`;
  const agent = await admin.agent.create({ data: { tenantId, name: "Dialler", status: "live" } });
  await admin.phoneNumber.create({ data: { tenantId, provider: "twilio", e164: NUMBER, agentId: agent.id } });
  clientId = (await admin.client.create({ data: { tenantId, firstName: "Plan", phoneE164: "+919800000977" } })).id;
});
afterAll(async () => {
  await admin.tenant.delete({ where: { id: tenantId } });
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});

const queue = async () => (await admin.outboundCall.create({ data: { tenantId, clientId, reason: "REMINDER", source: "manual", scheduledAt: new Date("2026-01-01T00:00:00Z") } })).id;
const row = (id: string) => admin.outboundCall.findUniqueOrThrow({ where: { id } });
const plan = (code: string | null) => admin.$executeRaw`UPDATE tenants SET plan_id = (SELECT id FROM plans WHERE code = ${code}) WHERE id = ${tenantId}::uuid`;

describe("voice.dial and the plan's AI call minutes", () => {
  it("skips a call on a plan without AI minutes, and when this month's are used up; calls on the trial", async () => {
    await plan("solo");
    const a = await queue();
    await dialDue(deps());
    expect(await row(a)).toMatchObject({ status: "skipped", statusReason: "The plan's AI call minutes for this month are used up" });

    await plan(null);
    const b = await queue();
    await dialDue(deps());
    expect((await row(b)).status).toBe("dialing");

    // 500 minutes (the trial's Pro/AI allowance for one branch) spent this month.
    await admin.$executeRaw`UPDATE outbound_calls SET status = 'completed' WHERE id = ${b}::uuid`;
    await admin.call.create({ data: { tenantId, direction: "outbound", fromE164: NUMBER, toE164: "+919800000977", provider: "twilio", status: "completed", durationS: 30_000, startedAt: noon } });
    const c = await queue();
    await dialDue(deps());
    expect((await row(c)).status).toBe("skipped");
  });
});
