// QA edge cases for Phase 14 push.send / push.deliver (Dev B): 404/410 delete only that row, 429/5xx/network retried a
// bounded number of times with capped backoff, other 4xx given up at once, push off without VAPID keys, a device moved
// to another person or a person taken out of a salon, and the payload never carrying a client's name or phone.
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { PUSH_QUEUE, type PushJob, type PushPayload } from "@salon/shared";
import { Job, QueueEvents } from "bullmq";
import { connectionFromUrl } from "../src/queues";
import { DELIVER_ATTEMPTS, deliverPush, fanOutPush, handlePushJob, PushSendError, type PushTransport, pushBackoff } from "../src/push/push";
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
const subscription = (userId: string, over: { expiresAt?: Date } = {}) =>
  admin.pushSubscription.create({ data: { userId, endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`, keys: keys(), ...over } });

/** A transport that answers what it is told (a status, or a network error), and remembers every call. */
function scripted(answer: (endpoint: string, n: number) => { status: number; retryAfter?: number | null }) {
  const sent: Array<{ endpoint: string; payload: string }> = [];
  const t: PushTransport = {
    async send(target, payload) {
      sent.push({ endpoint: target.endpoint, payload });
      const a = answer(target.endpoint, sent.filter((s) => s.endpoint === target.endpoint).length);
      if (a.status >= 200 && a.status < 300) return { statusCode: a.status };
      throw new PushSendError(`answered ${a.status}`, a.status, a.retryAfter ?? null);
    },
  };
  return { t, sent };
}
function deps(transport: PushTransport | null) {
  const queued: Array<{ job: Extract<PushJob, { kind: "deliver" }>; jobId: string }> = [];
  return { d: { prisma: app, transport, enqueue: async (job: Extract<PushJob, { kind: "deliver" }>, jobId: string) => void queued.push({ job, jobId }) }, queued };
}
const payload: PushPayload = { title: "You have a new notification", body: "Urban", link: "/", tenantId: DEMO.urban.id, tag: "t" };

/** A real queue and worker on Redis, with a 20 ms backoff so retries run inside the test. */
async function onQueue<T>(transport: PushTransport | null, fn: (w: ReturnType<typeof startPushWorkers>, events: QueueEvents) => Promise<T>): Promise<T> {
  const connection = connectionFromUrl(process.env.TEST_REDIS_URL ?? "redis://localhost:6379/14");
  const prefix = `qa-${randomUUID()}`;
  const w = startPushWorkers(connection, prefix, { prisma: app, transport }, () => undefined, () => 20);
  const events = new QueueEvents(PUSH_QUEUE, { connection, prefix });
  try {
    await events.waitUntilReady();
    return await fn(w, events);
  } finally {
    await events.close();
    await w.queue.obliterate({ force: true });
    await w.close();
  }
}

describe("404 / 410", () => {
  it("delete only that subscription; the person's other devices and other people's stay", async () => {
    for (const status of [404, 410]) {
      const gone = await subscription(userIds.urbanOwner!);
      const mine = await subscription(userIds.urbanOwner!);
      const theirs = await subscription(userIds.glowOwner!);
      const { t } = scripted((e) => (e === gone.endpoint ? { status } : { status: 201 }));
      expect(await deliverPush(deps(t).d, { subscriptionId: gone.id, userId: userIds.urbanOwner!, tenantId: DEMO.urban.id, payload })).toBe("gone");
      expect(await admin.pushSubscription.findMany({ where: { id: { in: [gone.id, mine.id, theirs.id] } }, select: { id: true } })).toHaveLength(2);
    }
  });
});

describe("retries", () => {
  it("a device that always answers 503 is tried exactly DELIVER_ATTEMPTS times, then fails; the row stays", async () => {
    const s = await subscription(userIds.urbanOwner!);
    const { t, sent } = scripted(() => ({ status: 503 }));
    await onQueue(t, async (w, events) => {
      const send = await w.queue.add("send", { kind: "send", tenantId: DEMO.urban.id, userIds: [userIds.urbanOwner!], type: "x", link: null }, { jobId: "send-503" });
      await send.waitUntilFinished(events, 10_000);
      const job = await Job.fromId(w.queue, `deliver-send-503-${s.id}`);
      await expect(job!.waitUntilFinished(events, 15_000)).rejects.toThrow(/503/);
      expect(sent.filter((x) => x.endpoint === s.endpoint)).toHaveLength(DELIVER_ATTEMPTS);
    });
    expect(await admin.pushSubscription.findUnique({ where: { id: s.id } })).not.toBeNull();
  });

  it("429 and network errors are retried; 400 and 413 are tried once", async () => {
    const cases: Array<[number, number]> = [
      [429, 2],
      [0, 2],
      [500, 2],
      [400, 1],
      [413, 1],
    ];
    for (const [status, tries] of cases) {
      const s = await subscription(userIds.urbanOwner!);
      // Fails once with the status, then succeeds (if it is tried again).
      const { t, sent } = scripted((_e, n) => (n === 1 ? { status } : { status: 201 }));
      await onQueue(t, async (w, events) => {
        const job = await w.queue.add("deliver", { kind: "deliver", subscriptionId: s.id, userId: userIds.urbanOwner!, tenantId: DEMO.urban.id, payload }, { jobId: `d-${status}`, attempts: DELIVER_ATTEMPTS, backoff: { type: "push" } });
        const done = job.waitUntilFinished(events, 10_000);
        if (tries === 2) await expect(done).resolves.toBe("sent");
        else await expect(done).rejects.toThrow(new RegExp(String(status)));
      });
      expect([status, sent.length]).toEqual([status, tries]);
    }
  });

  it("backoff grows from 10 s, honours Retry-After, and is capped at 6 hours", () => {
    const SIX_H = 6 * 60 * 60 * 1000;
    expect([1, 2, 3, 4, 5].map((n) => pushBackoff(n, new PushSendError("x", 503)))).toEqual([10_000, 20_000, 40_000, 80_000, 160_000]);
    expect(pushBackoff(0, undefined)).toBe(10_000);
    expect(pushBackoff(40, new PushSendError("x", 503))).toBe(SIX_H);
    expect(pushBackoff(1, new PushSendError("x", 429, 10 * 60 * 60 * 1000))).toBe(SIX_H);
    expect(pushBackoff(1, new PushSendError("x", 429, 0))).toBe(10_000);
    expect(pushBackoff(3, new PushSendError("x", 429, 5_000))).toBe(40_000);
    expect(pushBackoff(1, new Error("plain"))).toBe(10_000);
  });
});

describe("push off (no VAPID keys: no transport)", () => {
  it("send and deliver jobs complete without sending and without touching subscriptions", async () => {
    const s = await subscription(userIds.urbanOwner!);
    await onQueue(null, async (w, events) => {
      const send = await w.queue.add("send", { kind: "send", tenantId: DEMO.urban.id, userIds: [userIds.urbanOwner!], type: "x", link: null }, { jobId: "send-off" });
      expect(await send.waitUntilFinished(events, 10_000)).toEqual({ devices: 0 });
      expect(await Job.fromId(w.queue, `deliver-send-off-${s.id}`)).toBeUndefined();
      const deliver = await w.queue.add("deliver", { kind: "deliver", subscriptionId: s.id, userId: userIds.urbanOwner!, tenantId: DEMO.urban.id, payload }, { jobId: "deliver-off" });
      expect(await deliver.waitUntilFinished(events, 10_000)).toBe("off");
    });
    expect(await admin.pushSubscription.findUnique({ where: { id: s.id } })).not.toBeNull();
    // An expired one isn't cleaned up while push is off either (nothing is done at all).
    const old = await subscription(userIds.urbanOwner!, { expiresAt: new Date(Date.now() - 1000) });
    expect(await handlePushJob(deps(null).d, { data: { kind: "deliver", subscriptionId: old.id, userId: userIds.urbanOwner!, tenantId: DEMO.urban.id, payload } })).toBe("off");
  });
});

describe("whose device it is", () => {
  it("one device of someone in two salons: each salon's push carries that salon's id, name and tag", async () => {
    const dev = await subscription(userIds.multi!);
    const { t, sent } = scripted(() => ({ status: 201 }));
    const { d, queued } = deps(t);
    for (const tenantId of [DEMO.glow.id, DEMO.urban.id]) await fanOutPush(d, { kind: "send", tenantId, userIds: [userIds.multi!], type: "task_assigned", link: "/tasks/1" }, `two-${tenantId}`);
    for (const q of queued.filter((x) => x.job.subscriptionId === dev.id)) await deliverPush(d, q.job);
    const got = sent.filter((x) => x.endpoint === dev.endpoint).map((x) => JSON.parse(x.payload) as PushPayload);
    expect(got.map((p) => p.tag).sort()).toEqual([`${DEMO.glow.id}:task_assigned`, `${DEMO.urban.id}:task_assigned`].sort());
    expect(new Set(got.map((p) => p.body)).size).toBe(2);
  });

  it("someone taken out of a salon gets none of its pushes, even from a push.send queued before", async () => {
    const dev = await subscription(userIds.multi!);
    const m = await admin.membership.findFirstOrThrow({ where: { tenantId: DEMO.urban.id, userId: userIds.multi! } });
    await admin.membership.update({ where: { id: m.id }, data: { status: "disabled" } });
    try {
      const { t, sent } = scripted(() => ({ status: 201 }));
      const { d, queued } = deps(t);
      await fanOutPush(d, { kind: "send", tenantId: DEMO.urban.id, userIds: [userIds.multi!], type: "chat_message", link: "/messages/1" }, "after-removal");
      for (const q of queued.filter((x) => x.job.subscriptionId === dev.id)) await deliverPush(d, q.job);
      expect(sent.filter((x) => x.endpoint === dev.endpoint)).toEqual([]);
      // Glow, where they are still active, still reaches the same device.
      await fanOutPush(d, { kind: "send", tenantId: DEMO.glow.id, userIds: [userIds.multi!], type: "chat_message", link: "/messages/1" }, "still-glow");
      for (const q of queued.filter((x) => x.job.subscriptionId === dev.id && x.job.tenantId === DEMO.glow.id)) expect(await deliverPush(d, q.job)).toBe("sent");
    } finally {
      await admin.membership.update({ where: { id: m.id }, data: { status: "active" } });
    }
  });

  it("a delivery queued for one person isn't sent once the device has moved to another person", async () => {
    const dev = await subscription(userIds.urbanOwner!);
    const { t, sent } = scripted(() => ({ status: 201 }));
    const { d, queued } = deps(t);
    await fanOutPush(d, { kind: "send", tenantId: DEMO.urban.id, userIds: [userIds.urbanOwner!], type: "review_unhappy", link: "/reviews" }, "before-move");
    const job = queued.find((q) => q.job.subscriptionId === dev.id)!.job;
    // The API's subscribe upsert moves the endpoint: same row, new owner (glowOwner is not in Urban).
    await admin.pushSubscription.update({ where: { id: dev.id }, data: { userId: userIds.glowOwner!, keys: keys() } });
    await deliverPush(d, job);
    expect(sent.filter((x) => x.endpoint === dev.endpoint)).toEqual([]);
  });
});

describe("what a push carries", () => {
  it("low stock, review and chat pushes: generic title, salon name, link, id and tag only; no client names or phones", async () => {
    // Oldest first, so the demo seed's own clients (Ananya, रोहन, Sneha) are always in the set. Names shorter than 3
    // characters are left out of the name check: other suites add one-letter test clients ("a", "b") to this salon, and
    // such a "name" turns up inside any payload's ordinary words ("a new notification"); phones are still checked for all.
    const all = await admin.client.findMany({ where: { tenantId: DEMO.glow.id }, select: { firstName: true, lastName: true, phoneE164: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 20 });
    const clients = all.filter((cl) => cl.firstName.length >= 3);
    expect(clients.map((cl) => cl.firstName)).toEqual(expect.arrayContaining(["Ananya", "Sneha"]));
    expect(clients.length).toBeGreaterThan(0);
    const dev = await subscription(userIds.glowOwner!);
    const { t, sent } = scripted(() => ({ status: 201 }));
    const { d, queued } = deps(t);
    const c = clients[0]!;
    const jobs = [
      { type: "low_stock", link: "/inventory/00000000-0000-4000-8000-000000000001" },
      { type: "review_unhappy", link: "/reviews" },
      { type: "chat_message", link: "/messages/00000000-0000-4000-8000-000000000002" },
      // A send job carrying the notice's own text (it must never reach the payload) and unsafe links.
      { type: "chat_message", link: "//evil.example/x", title: `${c.firstName} ${c.lastName ?? ""} rated 1★`, body: `call ${c.phoneE164}` },
      { type: "review_unhappy", link: "https://evil.example/" },
    ];
    for (const [i, j] of jobs.entries()) await fanOutPush(d, { kind: "send", tenantId: DEMO.glow.id, userIds: [userIds.glowOwner!], ...j } as Extract<PushJob, { kind: "send" }>, `p-${i}`);
    for (const q of queued.filter((x) => x.job.subscriptionId === dev.id)) await deliverPush(d, q.job);
    const mine = sent.filter((x) => x.endpoint === dev.endpoint);
    expect(mine).toHaveLength(jobs.length);
    const salon = (await admin.tenant.findUniqueOrThrow({ where: { id: DEMO.glow.id } })).name;
    for (const s of mine) {
      const p = JSON.parse(s.payload) as Record<string, unknown>;
      expect(Object.keys(p).sort()).toEqual(["body", "link", "tag", "tenantId", "title"]);
      expect(p.body).toBe(salon);
      for (const cl of clients) expect(s.payload).not.toContain(cl.firstName);
      for (const cl of all) if (cl.phoneE164) expect(s.payload).not.toContain(cl.phoneE164.replace(/^\+/, ""));
    }
    expect(mine.map((s) => (JSON.parse(s.payload) as PushPayload).link)).toEqual(["/inventory/00000000-0000-4000-8000-000000000001", "/reviews", "/messages/00000000-0000-4000-8000-000000000002", "/", "/"]);
  });
});
