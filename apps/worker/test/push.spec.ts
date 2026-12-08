// Phase 14 push.send / push.deliver on a real Postgres and Redis: a notification reaches each device of each person
// (with a generic title in their language, the salon's name and the link only), a subscription the push service says is
// gone (404 / 410) is deleted, a busy one (429, 5xx) is tried again no sooner than Retry-After, a refused one (403) is
// given up, one device of someone in two salons gets each salon's push with that salon's name, and the fake transport
// builds the real encrypted request without any network.
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { PUSH_QUEUE, type PushJob, type PushPayload } from "@salon/shared";
import { Job, QueueEvents, UnrecoverableError } from "bullmq";
import { connectionFromUrl } from "../src/queues";
import { deliverPush, fakePushTransport, fanOutPush, handlePushJob, PushBuildError, PushSendError, type PushTransport, pushBackoff, retryAfterMs, webPushTransport } from "../src/push/push";
import * as webpush from "web-push";
import { startPushWorkers } from "../src/push/workers";

let admin: PrismaClient;
let app: PrismaClient;
const userIds: Record<string, string> = {};

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 4 });
  for (const [k, email] of Object.entries(DEMO.users)) userIds[k] = (await admin.user.findUniqueOrThrow({ where: { email } })).id;
});
afterAll(async () => {
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});

function keys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
}
// A real push service's host: the worker refuses any other (review fix #1), so the old push.example.test is gone.
async function subscription(userId: string, over: { expiresAt?: Date; endpoint?: string } = {}) {
  return admin.pushSubscription.create({ data: { userId, endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`, keys: keys(), ...over } });
}
/** A transport that answers what it is told, and remembers what it was asked. */
function scripted(answer: (endpoint: string) => { status: number; retryAfter?: string }) {
  const sent: Array<{ endpoint: string; payload: PushPayload }> = [];
  const t: PushTransport = {
    async send(target, payload) {
      sent.push({ endpoint: target.endpoint, payload: JSON.parse(payload) as PushPayload });
      const a = answer(target.endpoint);
      if (a.status >= 200 && a.status < 300) return { statusCode: a.status };
      throw new PushSendError(`push service answered ${a.status}`, a.status, retryAfterMs(a.retryAfter));
    },
  };
  return { t, sent };
}
function deps(transport: PushTransport | null) {
  const queued: Array<{ job: Extract<PushJob, { kind: "deliver" }>; jobId: string }> = [];
  return { d: { prisma: app, transport, enqueue: async (job: Extract<PushJob, { kind: "deliver" }>, jobId: string) => void queued.push({ job, jobId }) }, queued };
}

describe("push.send", () => {
  it("one delivery per device of the people named; generic title in their language, the salon's name, the link", async () => {
    const a = await subscription(userIds.glowOwner!);
    const b = await subscription(userIds.glowOwner!);
    await admin.user.update({ where: { id: userIds.glowOwner! }, data: { locale: "fr" } });
    const { d, queued } = deps(scripted(() => ({ status: 201 })).t);
    const out = await fanOutPush(d, { kind: "send", tenantId: DEMO.glow.id, userIds: [userIds.glowOwner!], type: "low_stock", link: "/inventory/x" }, "j1");
    expect(out.devices).toBeGreaterThanOrEqual(2);
    const mine = queued.filter((q) => [a.id, b.id].includes(q.job.subscriptionId));
    expect(mine).toHaveLength(2);
    const salon = (await admin.tenant.findUniqueOrThrow({ where: { id: DEMO.glow.id } })).name;
    for (const q of mine) {
      expect(q.jobId).toBe(`deliver-j1-${q.job.subscriptionId}`);
      expect(q.job.payload).toEqual({ title: "Vous avez une nouvelle notification", body: salon, link: "/inventory/x", tenantId: DEMO.glow.id, tag: `${DEMO.glow.id}:low_stock` });
    }
    await admin.user.update({ where: { id: userIds.glowOwner! }, data: { locale: "en" } });
  });

  it("no devices: nothing queued; push off (no transport): nothing done", async () => {
    const { d, queued } = deps(scripted(() => ({ status: 201 })).t);
    expect(await fanOutPush(d, { kind: "send", tenantId: DEMO.glow.id, userIds: [randomUUID()], type: "x", link: null }, "j2")).toEqual({ devices: 0 });
    expect(queued).toEqual([]);
    const off = deps(null);
    expect(await fanOutPush(off.d, { kind: "send", tenantId: DEMO.glow.id, userIds: [userIds.glowOwner!], type: "x", link: null }, "j3")).toEqual({ devices: 0 });
  });

  it("one device of someone in two salons gets each salon's push, each with that salon's name and id", async () => {
    const dev = await subscription(userIds.multi!);
    const { t, sent } = scripted(() => ({ status: 201 }));
    const { d, queued } = deps(t);
    for (const tenantId of [DEMO.glow.id, DEMO.urban.id]) await fanOutPush(d, { kind: "send", tenantId, userIds: [userIds.multi!], type: "chat_message", link: "/messages/1" }, `two-${tenantId}`);
    for (const q of queued.filter((x) => x.job.subscriptionId === dev.id)) expect(await deliverPush(d, q.job)).toBe("sent");
    const names = await admin.tenant.findMany({ where: { id: { in: [DEMO.glow.id, DEMO.urban.id] } }, select: { id: true, name: true } });
    expect(sent.filter((s) => s.endpoint === dev.endpoint).map((s) => [s.payload.tenantId, s.payload.body]).sort()).toEqual(names.map((n) => [n.id, n.name]).sort());
  });
});

describe("push.deliver", () => {
  const payload: PushPayload = { title: "You have a new notification", body: "Glow", link: "/", tenantId: DEMO.glow.id, tag: "t" };

  it("410 and 404 delete the subscription", async () => {
    for (const status of [410, 404]) {
      const s = await subscription(userIds.urbanOwner!);
      const { d } = deps(scripted(() => ({ status })).t);
      expect(await deliverPush(d, { subscriptionId: s.id, userId: userIds.urbanOwner!, tenantId: DEMO.urban.id, payload })).toBe("gone");
      expect(await admin.pushSubscription.findUnique({ where: { id: s.id } })).toBeNull();
    }
  });

  it("429 and 5xx are tried again (the row stays), no sooner than Retry-After; 403 is given up", async () => {
    const s = await subscription(userIds.urbanOwner!);
    const busy = deps(scripted(() => ({ status: 429, retryAfter: "120" })).t);
    const err = await deliverPush(busy.d, { subscriptionId: s.id, userId: userIds.urbanOwner!, tenantId: DEMO.urban.id, payload }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PushSendError);
    expect((err as PushSendError).retryAfterMs).toBe(120_000);
    expect(pushBackoff(1, err as Error)).toBe(120_000);
    expect(pushBackoff(1, new PushSendError("x", 503))).toBe(10_000);
    expect(pushBackoff(3, new PushSendError("x", 503))).toBe(40_000);
    await expect(deliverPush(deps(scripted(() => ({ status: 503 })).t).d, { subscriptionId: s.id, userId: userIds.urbanOwner!, tenantId: DEMO.urban.id, payload })).rejects.toBeInstanceOf(PushSendError);
    await expect(deliverPush(deps(scripted(() => ({ status: 403 })).t).d, { subscriptionId: s.id, userId: userIds.urbanOwner!, tenantId: DEMO.urban.id, payload })).rejects.toBeInstanceOf(UnrecoverableError);
    expect(await admin.pushSubscription.findUnique({ where: { id: s.id } })).not.toBeNull();
  });

  it("an expired subscription is deleted instead of sent; a missing one is skipped", async () => {
    const s = await subscription(userIds.urbanOwner!, { expiresAt: new Date(Date.now() - 1000) });
    const { t, sent } = scripted(() => ({ status: 201 }));
    expect(await deliverPush(deps(t).d, { subscriptionId: s.id, userId: userIds.urbanOwner!, tenantId: DEMO.urban.id, payload })).toBe("expired");
    expect(sent).toEqual([]);
    expect(await admin.pushSubscription.findUnique({ where: { id: s.id } })).toBeNull();
    expect(await deliverPush(deps(t).d, { subscriptionId: randomUUID(), userId: userIds.urbanOwner!, tenantId: DEMO.urban.id, payload })).toBe("missing");
  });

  it("Retry-After as an HTTP date", () => {
    const now = Date.parse("2026-12-08T10:00:00Z");
    expect(retryAfterMs("Tue, 08 Dec 2026 10:01:00 GMT", now)).toBe(60_000);
    expect(retryAfterMs(undefined)).toBeNull();
    expect(retryAfterMs("soon")).toBeNull();
  });

  it("unknown job kinds fail loudly", async () => {
    await expect(handlePushJob(deps(null).d, { data: { kind: "nope" } as never })).rejects.toThrow(/Unknown push job kind/);
  });
});

describe("the fake transport (CHANNELS_MODE=fake)", () => {
  it("builds the real encrypted request (no network) and keeps it; a bad key fails as it would", async () => {
    const t = fakePushTransport();
    const target = { endpoint: "https://push.example.test/abc", keys: keys() };
    await expect(t.send(target, JSON.stringify({ hello: 1 }))).resolves.toEqual({ statusCode: 201 });
    expect(t.sent).toEqual([{ endpoint: target.endpoint, payload: '{"hello":1}' }]);
    const bad = await t.send({ ...target, keys: { p256dh: "AAAA", auth: "BBBB" } }, "x").catch((e: unknown) => e);
    // Review fix #6: a request that can't be built is a PushBuildError (given up, row deleted), no longer a 400.
    expect(bad).toBeInstanceOf(PushBuildError);
  });
});

describe("the push queue on real Redis", () => {
  it("send fans out; a device answering 429 then 201 is tried again and delivered once; a 410 one is deleted", async () => {
    const connection = connectionFromUrl(process.env.TEST_REDIS_URL ?? "redis://localhost:6379/8");
    const prefix = `test-${randomUUID()}`;
    const ok = await subscription(userIds.urbanOwner!);
    const gone = await subscription(userIds.urbanOwner!);
    let busyOnce = true;
    const { t, sent } = scripted((endpoint) => {
      if (endpoint === gone.endpoint) return { status: 410 };
      if (endpoint === ok.endpoint && busyOnce) {
        busyOnce = false;
        return { status: 429, retryAfter: "0" };
      }
      return { status: 201 };
    });
    const w = startPushWorkers(connection, prefix, { prisma: app, transport: t }, () => undefined, () => 50);
    const events = new QueueEvents(PUSH_QUEUE, { connection, prefix });
    try {
      await events.waitUntilReady();
      const job = await w.queue.add("send", { kind: "send", tenantId: DEMO.urban.id, userIds: [userIds.urbanOwner!], type: "x", link: null }, { jobId: "send-e2e" });
      await job.waitUntilFinished(events, 10_000);
      const okJob = await Job.fromId(w.queue, `deliver-send-e2e-${ok.id}`);
      const goneJob = await Job.fromId(w.queue, `deliver-send-e2e-${gone.id}`);
      expect(await okJob!.waitUntilFinished(events, 10_000)).toBe("sent");
      expect(await goneJob!.waitUntilFinished(events, 10_000)).toBe("gone");
      expect(sent.filter((s) => s.endpoint === ok.endpoint)).toHaveLength(2);
      expect(await admin.pushSubscription.findUnique({ where: { id: gone.id } })).toBeNull();
    } finally {
      await events.close();
      await w.queue.obliterate({ force: true });
      await w.close();
    }
  });
});

/* ---------------- review fixes (Phase 14 code review) ---------------- */

describe("push.deliver: whose, where, and still a member (review fixes #1, #2, #6)", () => {
  const payload: PushPayload = { title: "You have a new notification", body: "Urban", link: "/", tenantId: DEMO.urban.id, tag: "t" };
  const job = (subscriptionId: string, userId = userIds.urbanOwner!, tenantId: string = DEMO.urban.id) => ({ subscriptionId, userId, tenantId, payload });

  it("fan-out puts the person and the salon on each delivery", async () => {
    const s = await subscription(userIds.urbanOwner!);
    const { d, queued } = deps(scripted(() => ({ status: 201 })).t);
    await fanOutPush(d, { kind: "send", tenantId: DEMO.urban.id, userIds: [userIds.urbanOwner!], type: "x", link: null }, "who");
    const mine = queued.find((q) => q.job.subscriptionId === s.id)!;
    expect(mine.job).toMatchObject({ kind: "deliver", userId: userIds.urbanOwner!, tenantId: DEMO.urban.id });
  });

  it("an endpoint that isn't a known push service on 443, or is an IP address, is never called, and its row goes", async () => {
    for (const endpoint of [
      "https://169.254.169.254/latest/meta-data",
      "https://127.0.0.1/x",
      "https://[::1]/x",
      "https://0x7f.1/x",
      "https://internal.example.test/x",
      "https://fcm.googleapis.com:8443/fcm/send/x",
      "https://fcm.googleapis.com.evil.test/x",
      "https://user:pw@fcm.googleapis.com/x",
    ]) {
      const s = await subscription(userIds.urbanOwner!, { endpoint });
      const { t, sent } = scripted(() => ({ status: 201 }));
      expect([endpoint, await deliverPush(deps(t).d, job(s.id))]).toEqual([endpoint, "refused"]);
      expect(sent).toEqual([]);
      expect(await admin.pushSubscription.findUnique({ where: { id: s.id } })).toBeNull();
    }
    // The known services are let through.
    for (const endpoint of ["https://fcm.googleapis.com/fcm/send/a", "https://updates.push.services.mozilla.com/wpush/v2/a", "https://web.push.apple.com/a", "https://wns2-par02p.notify.windows.com/w/?token=a"]) {
      const s = await subscription(userIds.urbanOwner!, { endpoint: `${endpoint}${randomUUID()}` });
      expect(await deliverPush(deps(scripted(() => ({ status: 201 })).t).d, job(s.id))).toBe("sent");
    }
  });

  it("a subscription that now belongs to someone else is skipped (and kept for them)", async () => {
    const s = await subscription(userIds.glowOwner!);
    const { t, sent } = scripted(() => ({ status: 201 }));
    expect(await deliverPush(deps(t).d, job(s.id, userIds.urbanOwner!))).toBe("moved");
    expect(sent).toEqual([]);
    expect(await admin.pushSubscription.findUnique({ where: { id: s.id } })).not.toBeNull();
  });

  it("someone not (or no longer) an active member of the salon gets nothing, checked again on a retry", async () => {
    // Not a member of that salon at all.
    const g = await subscription(userIds.glowOwner!);
    expect(await deliverPush(deps(scripted(() => ({ status: 201 })).t).d, job(g.id, userIds.glowOwner!, DEMO.urban.id))).toBe("not-member");
    // A member whose first try is busy (429), then is disabled before the retry: the retry sends nothing.
    const s = await subscription(userIds.multi!);
    const { t, sent } = scripted(() => ({ status: 429 }));
    await expect(deliverPush(deps(t).d, job(s.id, userIds.multi!))).rejects.toBeInstanceOf(PushSendError);
    expect(sent).toHaveLength(1);
    await admin.membership.updateMany({ where: { tenantId: DEMO.urban.id, userId: userIds.multi! }, data: { status: "disabled" } });
    try {
      expect(await deliverPush(deps(t).d, job(s.id, userIds.multi!))).toBe("not-member");
      expect(sent).toHaveLength(1);
    } finally {
      await admin.membership.updateMany({ where: { tenantId: DEMO.urban.id, userId: userIds.multi! }, data: { status: "active" } });
    }
  });

  it("a delivery queued without its person and salon is dropped", async () => {
    const s = await subscription(userIds.urbanOwner!);
    const { t, sent } = scripted(() => ({ status: 201 }));
    expect(await deliverPush(deps(t).d, { subscriptionId: s.id, payload })).toBe("missing");
    expect(sent).toEqual([]);
  });

  it("keys web-push can't use: no network call, the row is deleted, the job given up (no retry)", async () => {
    const vapid = { subject: "mailto:push@salon.test", ...webpush.generateVAPIDKeys() };
    const live = webPushTransport(vapid);
    // Built before any network call: an unreachable host would otherwise surface as a network error (status 0).
    const err = await live.send({ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh: "AAAA", auth: "BBBB" } }, "x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PushBuildError);
    const s = await admin.pushSubscription.create({ data: { userId: userIds.urbanOwner!, endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`, keys: { p256dh: "AAAA", auth: "BBBB" } } });
    await expect(deliverPush(deps(fakePushTransport(vapid)).d, job(s.id))).rejects.toBeInstanceOf(UnrecoverableError);
    expect(await admin.pushSubscription.findUnique({ where: { id: s.id } })).toBeNull();
  });
});

describe("low stock: one summary push per person (review fix #5)", () => {
  it("a send with lowStockCount carries 'N items are low' in the person's language, nothing else about the items", async () => {
    const s = await subscription(userIds.glowOwner!);
    const { d, queued } = deps(scripted(() => ({ status: 201 })).t);
    await fanOutPush(d, { kind: "send", tenantId: DEMO.glow.id, userIds: [userIds.glowOwner!], type: "low_stock", link: "/inventory", lowStockCount: 3 }, "ls");
    const q = queued.find((x) => x.job.subscriptionId === s.id)!;
    expect(q.job.payload.title).toBe("3 items are low on stock");
    expect(q.job.payload.link).toBe("/inventory");
  });
});
