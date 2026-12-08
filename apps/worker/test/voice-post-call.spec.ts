// Phase 13 voice.post_call and the scans that queue calls, on a real Postgres (RLS), with the deterministic AI_MODE=fake
// stand-in: segments, summary, memory facts, the outbound call's outcome and the follow-up message, each saved once
// however often the job runs; a failing AI leaves the call without a summary; another salon's call is not touched.
import { fakeCallAi } from "@salon/ai-tools";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import type { CallSegment, VoiceMessageJob } from "@salon/shared";
import { handleVoiceJob } from "../src/queues";
import { fakeTwilioCalls } from "../src/voice/dial";
import { postCall, type PostCallDeps } from "../src/voice/post-call";
import { callClientsOfAbsentStaff, escalateUnansweredReminders } from "../src/voice/scans";

const SALON = "+15145550951";
let admin: PrismaClient;
let app: PrismaClient;
let messages: VoiceMessageJob[];
let clientId: string;
const made = { clients: [] as string[], households: [] as string[] };

const deps = (): PostCallDeps => ({ prisma: app, ai: { fetch: fakeCallAi(), apiKey: "fake", model: "fake-model" }, message: async (m) => void messages.push(m) });
const SEGMENTS: CallSegment[] = [
  { speaker: "caller", text: "Hi, I need to move my appointment. Please call me back with a time.", startMs: 0, endMs: 3000 },
  { speaker: "agent", text: "Of course, I rescheduled it to Friday.", startMs: 3000, endMs: 6000 },
  { speaker: "caller", text: "Thanks. I prefer the morning.", startMs: 6000, endMs: 8000 },
];

async function callFor(client: string | null, over: { tenantId?: string } = {}) {
  return (
    await admin.call.create({
      data: { tenantId: over.tenantId ?? DEMO.glow.id, direction: "inbound", fromE164: "+919800000951", toE164: SALON, provider: "twilio", status: "completed", clientId: client, startedAt: new Date("2026-12-08T06:30:00Z"), durationS: 40 },
    })
  ).id;
}

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 8 });
  clientId = (await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "Post", phoneE164: "+919800000951" } })).id;
  made.clients.push(clientId);
});
afterAll(async () => {
  await admin.call.deleteMany({ where: { toE164: SALON } });
  await admin.outboundCall.deleteMany({ where: { clientId: { in: made.clients } } });
  await admin.client.deleteMany({ where: { id: { in: made.clients } } });
  await admin.household.deleteMany({ where: { id: { in: made.households } } });
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});
beforeEach(() => {
  messages = [];
});

describe("voice.post_call", () => {
  it("saves the transcript, the summary, the client's facts and the outbound outcome, and asks for a follow-up message", async () => {
    const callId = await callFor(clientId);
    const o = await admin.outboundCall.create({ data: { tenantId: DEMO.glow.id, clientId, callId, reason: "REMINDER", source: "manual", scheduledAt: new Date(), status: "completed" } });
    const r = await postCall(deps(), { tenantId: DEMO.glow.id, callId, segments: SEGMENTS });
    expect(r).toEqual({ segments: 3, summary: true, facts: 1, followUp: true });
    expect(await admin.callTranscriptSegment.findMany({ where: { callId }, orderBy: { startMs: "asc" }, select: { speaker: true, text: true, startMs: true, endMs: true } })).toEqual(SEGMENTS);
    expect(await admin.callSummary.findUnique({ where: { callId } })).toMatchObject({
      tenantId: DEMO.glow.id,
      summary: "Caller said: Hi, I need to move my appointment. Please call me back with a time.",
      intent: "Reschedule",
      sentiment: "positive",
      outcome: "rescheduled",
      followUpRequired: true,
      nextAction: "Call the client back",
      confidence: 0.8,
    });
    expect(await admin.memoryFact.findMany({ where: { sourceCallId: callId }, select: { clientId: true, type: true, factKey: true, fact: true, confidence: true } })).toEqual([
      { clientId, type: "PREFERENCE", factKey: "preference", fact: "the morning", confidence: 0.8 },
    ]);
    expect(await admin.outboundCall.findUnique({ where: { id: o.id } })).toMatchObject({ outcome: "rescheduled" });
    expect(messages).toEqual([{ tenantId: DEMO.glow.id, kind: "call_follow_up", phone: "+919800000951", clientId, callId, dedupeKey: `call_follow_up:${callId}` }]);
  });

  it("run again (a retry, a duplicate job): the same rows, no second copy", async () => {
    const callId = await callFor(clientId);
    await postCall(deps(), { tenantId: DEMO.glow.id, callId, segments: SEGMENTS });
    await postCall(deps(), { tenantId: DEMO.glow.id, callId, segments: SEGMENTS });
    expect(await admin.callTranscriptSegment.count({ where: { callId } })).toBe(3);
    expect(await admin.callSummary.count({ where: { callId } })).toBe(1);
    expect(await admin.memoryFact.count({ where: { sourceCallId: callId } })).toBe(1);
    // The same dedupe key both times: the queue's job id and the notification log send it once.
    expect(new Set(messages.map((m) => m.dedupeKey)).size).toBe(1);
  });

  it("a failing AI fails the job; the call and its transcript stay, without a summary", async () => {
    const callId = await callFor(clientId);
    await expect(postCall(deps(), { tenantId: DEMO.glow.id, callId, segments: [{ speaker: "caller", text: "FAIL_AI please", startMs: 0, endMs: 1 }] })).rejects.toThrow(/AI service/);
    expect(await admin.call.findUnique({ where: { id: callId } })).toMatchObject({ status: "completed" });
    expect(await admin.callTranscriptSegment.count({ where: { callId } })).toBe(1);
    expect(await admin.callSummary.count({ where: { callId } })).toBe(0);
    expect(messages).toEqual([]);
  });

  it("nothing said: no summary; no client: no facts and no message", async () => {
    const silent = await callFor(clientId);
    expect(await postCall(deps(), { tenantId: DEMO.glow.id, callId: silent, segments: [] })).toEqual({ segments: 0, summary: false, facts: 0, followUp: false });
    const stranger = await callFor(null);
    expect(await postCall(deps(), { tenantId: DEMO.glow.id, callId: stranger, segments: SEGMENTS })).toEqual({ segments: 3, summary: true, facts: 0, followUp: false });
    expect(await admin.memoryFact.count({ where: { sourceCallId: stranger } })).toBe(0);
    expect(messages).toEqual([]);
  });

  it("a family's shared phone: a summary, but no one's memory facts", async () => {
    const home = await admin.household.create({ data: { tenantId: DEMO.glow.id, name: "Post family" } });
    made.households.push(home.id);
    const a = await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "Pa", phoneE164: "+919800000952", householdId: home.id } });
    const b = await admin.client.create({ data: { tenantId: DEMO.glow.id, firstName: "Pb", householdId: home.id } });
    made.clients.push(a.id, b.id);
    const callId = await callFor(a.id);
    expect(await postCall(deps(), { tenantId: DEMO.glow.id, callId, segments: SEGMENTS })).toMatchObject({ summary: true, facts: 0 });
    expect(await admin.memoryFact.count({ where: { sourceCallId: callId } })).toBe(0);
  });

  it("another salon's call is not there (RLS): nothing saved", async () => {
    const callId = await callFor(clientId);
    expect(await postCall(deps(), { tenantId: DEMO.urban.id, callId, segments: SEGMENTS })).toEqual({ segments: 0, summary: false, facts: 0, followUp: false });
    expect(await admin.callTranscriptSegment.count({ where: { callId } })).toBe(0);
    expect(await admin.callSummary.count({ where: { callId } })).toBe(0);
  });

  it("runs as a voice job; an unknown kind fails loudly", async () => {
    const callId = await callFor(clientId);
    const d = { ...deps(), fetch: fakeTwilioCalls(), env: { VOICE_PUBLIC_URL: "x", TWILIO_ACCOUNT_SID: "", TWILIO_AUTH_TOKEN: "", TWILIO_MACHINE_DETECTION: "Enable" as const, TWILIO_MACHINE_DETECTION_TIMEOUT: 3, VOICE_TENANT_CONCURRENCY: 2 } };
    await expect(handleVoiceJob(d, { data: { kind: "post_call", tenantId: DEMO.glow.id, callId, segments: SEGMENTS } })).resolves.toMatchObject({ summary: true });
    await expect(handleVoiceJob(d, { data: { kind: "nope" } as never })).rejects.toThrow(/Unknown voice job kind: nope/);
  });
});

describe("scans that queue calls", () => {
  let appt: { id: string; clientId: string; startsAt: Date; staffId: string; createdAt: Date };
  let agentId: string;

  beforeAll(async () => {
    const a = await admin.appointment.findFirstOrThrow({
      where: { tenantId: DEMO.glow.id, clientId: { not: null }, deletedAt: null, status: { in: ["pending", "confirmed"] }, appointmentItems: { some: { deletedAt: null } } },
      include: { appointmentItems: { where: { deletedAt: null }, take: 1 } },
      orderBy: { startsAt: "desc" },
    });
    appt = { id: a.id, clientId: a.clientId!, startsAt: a.startsAt, staffId: a.appointmentItems[0]!.staffId, createdAt: a.createdAt };
    agentId = (await admin.agent.create({ data: { tenantId: DEMO.glow.id, name: "Escalation agent", status: "live" } })).id;
  });
  afterAll(async () => {
    await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id, source: { in: ["reminder_escalate", "staff_absence"] } } });
    await admin.notificationLog.deleteMany({ where: { tenantId: DEMO.glow.id, dedupeKey: { startsWith: "test-escalate:" } } });
    await admin.staffTimeOff.deleteMany({ where: { tenantId: DEMO.glow.id, reason: "test absence" } });
    await admin.agent.deleteMany({ where: { id: agentId } });
  });

  it("wa.reminder.escalate: an unanswered WhatsApp reminder becomes one REMINDER call, only when the salon turned it on", async () => {
    const now = new Date(appt.startsAt.getTime() - 20 * 3_600_000);
    await admin.notificationLog.create({
      data: { tenantId: DEMO.glow.id, clientId: appt.clientId, appointmentId: appt.id, event: "reminder_24h", channel: "whatsapp", recipient: "+919800000000", dedupeKey: `test-escalate:${appt.id}`, body: "Reminder", status: "delivered", sentAt: new Date(now.getTime() - 4 * 3_600_000), createdAt: new Date(now.getTime() - 4 * 3_600_000) },
    });
    // Off (no agent has reminder_call_after_hours): nothing.
    expect(await escalateUnansweredReminders(app, now)).toEqual({ found: 0, queued: 0 });
    await admin.agent.update({ where: { id: agentId }, data: { reminderCallAfterHours: 5 } });
    expect(await escalateUnansweredReminders(app, now)).toEqual({ found: 0, queued: 0 }); // only 4 h so far
    await admin.agent.update({ where: { id: agentId }, data: { reminderCallAfterHours: 3 } });
    expect(await escalateUnansweredReminders(app, now)).toEqual({ found: 1, queued: 1 });
    expect(await escalateUnansweredReminders(app, now)).toEqual({ found: 0, queued: 0 });
    expect(await admin.outboundCall.findMany({ where: { dedupeKey: `reminder_escalate:${appt.id}` } })).toEqual([
      expect.objectContaining({ tenantId: DEMO.glow.id, clientId: appt.clientId, reason: "REMINDER", source: "reminder_escalate", refType: "appointment", refId: appt.id, status: "pending" }),
    ]);
  });

  it("wa.reminder.escalate: not when the client tapped a button since", async () => {
    await admin.outboundCall.deleteMany({ where: { dedupeKey: `reminder_escalate:${appt.id}` } });
    const now = new Date(appt.startsAt.getTime() - 20 * 3_600_000);
    await admin.notificationLog.create({
      data: { tenantId: DEMO.glow.id, clientId: appt.clientId, appointmentId: appt.id, event: "whatsapp_reply", channel: "whatsapp", recipient: "+919800000000", dedupeKey: `test-escalate:reply:${appt.id}`, body: "Confirm", status: "delivered", sentAt: new Date(now.getTime() - 3_600_000), createdAt: new Date(now.getTime() - 3_600_000) },
    });
    expect(await escalateUnansweredReminders(app, now)).toEqual({ found: 0, queued: 0 });
  });

  it("voice.staff_absence: time off over an earlier booking queues one call per client, once", async () => {
    const now = new Date(appt.startsAt.getTime() - 48 * 3_600_000);
    const off = await admin.staffTimeOff.create({ data: { tenantId: DEMO.glow.id, staffId: appt.staffId, startsAt: new Date(appt.startsAt.getTime() - 3_600_000), endsAt: new Date(appt.startsAt.getTime() + 3_600_000), reason: "test absence" } });
    const first = await callClientsOfAbsentStaff(app, now);
    expect(first.queued).toBeGreaterThanOrEqual(1);
    expect(first.queued).toBe(first.found);
    expect(await callClientsOfAbsentStaff(app, now)).toEqual({ found: 0, queued: 0 });
    expect(await admin.outboundCall.findMany({ where: { dedupeKey: `staff_absence:${off.id}:${appt.clientId}` } })).toEqual([
      expect.objectContaining({ reason: "STAFF_ABSENCE_RESCHEDULE", source: "staff_absence", refType: "appointment", clientId: appt.clientId }),
    ]);
    // After the booking has passed: nothing more.
    await admin.outboundCall.deleteMany({ where: { tenantId: DEMO.glow.id, source: "staff_absence" } });
    expect(await callClientsOfAbsentStaff(app, new Date(appt.startsAt.getTime() + 2 * 3_600_000))).toMatchObject({ queued: 0 });
  });
});
