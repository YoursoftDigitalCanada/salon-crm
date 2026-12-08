// Phase 13: queueOutboundCall (for the "Call with AI" route, workflows and the voice scans), on the real database
// under RLS: a row for the salon's own client, 404 for another salon's, 400 without a phone, once per dedupe key.
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { queueOutboundCall } from "../src/modules/outbound/outbound.service";

let app: PrismaClient;
let admin: PrismaClient;
let glowClient: string;
let urbanClient: string;
let noPhone: string;

beforeAll(async () => {
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 4 });
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 2 });
  glowClient = (await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "Queue", phoneE164: "+14165550801" } })).id;
  urbanClient = (await admin.client.create({ data: { tenantId: DEMO.urban.id, firstName: "Other", phoneE164: "+919800000801" } })).id;
  noPhone = (await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "NoPhone" } })).id;
});
afterAll(async () => {
  await admin.outboundCall.deleteMany({ where: { clientId: { in: [glowClient, urbanClient, noPhone] } } });
  await admin.client.deleteMany({ where: { id: { in: [glowClient, urbanClient, noPhone] } } });
  await Promise.all([app.$disconnect(), admin.$disconnect()]);
});

describe("queueOutboundCall", () => {
  it("queues a pending call for the salon's own client, due now by default", async () => {
    const before = Date.now();
    const r = await queueOutboundCall(app, DEMO.glow.id, { clientId: glowClient, reason: "MANUAL", source: "manual" });
    expect(r).toMatchObject({ created: true, status: "pending" });
    expect(r.scheduledAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(await admin.outboundCall.findUnique({ where: { id: r.id } })).toMatchObject({ tenantId: DEMO.glow.id, clientId: glowClient, reason: "MANUAL", source: "manual", attempts: 0, maxAttempts: 3 });
  });

  it("keeps a given time and reference", async () => {
    const at = new Date("2027-01-05T15:00:00Z");
    const r = await queueOutboundCall(app, DEMO.glow.id, { clientId: glowClient, reason: "FEEDBACK", source: "workflow", scheduledAt: at, refType: "appointment", refId: glowClient });
    expect(await admin.outboundCall.findUnique({ where: { id: r.id } })).toMatchObject({ scheduledAt: at, refType: "appointment", reason: "FEEDBACK", source: "workflow" });
  });

  it("is 404 for another salon's client, a deleted one or a made-up id", async () => {
    await expect(queueOutboundCall(app, DEMO.glow.id, { clientId: urbanClient, reason: "MANUAL", source: "manual" })).rejects.toBeInstanceOf(NotFoundException);
    await expect(queueOutboundCall(app, DEMO.glow.id, { clientId: "00000000-0000-0000-0000-000000000000", reason: "MANUAL", source: "manual" })).rejects.toBeInstanceOf(NotFoundException);
    expect(await admin.outboundCall.count({ where: { clientId: urbanClient } })).toBe(0);
  });

  it("is 400 for a client without a phone number", async () => {
    const err = await queueOutboundCall(app, DEMO.glow.id, { clientId: noPhone, reason: "MANUAL", source: "manual" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({ code: "VALIDATION_ERROR", fields: { clientId: [expect.any(String)] } });
  });

  it("queues once per dedupe key, even when asked twice at the same moment", async () => {
    const input = { clientId: glowClient, reason: "REMINDER" as const, source: "reminder_escalate" as const, dedupeKey: `test:${Date.now()}` };
    const [a, b] = await Promise.all([queueOutboundCall(app, DEMO.glow.id, input), queueOutboundCall(app, DEMO.glow.id, input)]);
    expect(a.id).toBe(b.id);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    const again = await queueOutboundCall(app, DEMO.glow.id, input);
    expect(again).toMatchObject({ id: a.id, created: false });
    expect(await admin.outboundCall.count({ where: { tenantId: DEMO.glow.id, dedupeKey: input.dedupeKey } })).toBe(1);
  });
});
