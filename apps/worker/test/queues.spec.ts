import { randomUUID } from "node:crypto";
import { QueueEvents } from "bullmq";
import { connectionFromUrl, handleSystemJob, startWorkers } from "../src/queues";

describe("connectionFromUrl", () => {
  it("parses host, port and db", () => {
    expect(connectionFromUrl("redis://localhost:6380/2")).toMatchObject({ host: "localhost", port: 6380, db: 2, maxRetriesPerRequest: null });
  });
  it("defaults the port and decodes credentials", () => {
    expect(connectionFromUrl("redis://user:p%40ss@cache.internal")).toMatchObject({ host: "cache.internal", port: 6379, username: "user", password: "p@ss" });
  });
  it("enables TLS for rediss://", () => {
    expect(connectionFromUrl("rediss://h:6380")).toHaveProperty("tls");
  });
  it("throws on garbage", () => {
    expect(() => connectionFromUrl("not a url")).toThrow();
  });
});

describe("handleSystemJob", () => {
  it("handles heartbeat", async () => {
    await expect(handleSystemJob({ data: { kind: "heartbeat", at: "now" } })).resolves.toEqual({ ok: true, kind: "heartbeat" });
  });
  it("fails loudly on an unknown kind", async () => {
    await expect(handleSystemJob({ data: { kind: "nope" } as never })).rejects.toThrow(/Unknown system job kind: nope/);
  });
});

describe("worker against real Redis", () => {
  const connection = connectionFromUrl(process.env.REDIS_URL ?? "redis://localhost:6379");
  const prefix = `test-${randomUUID()}`; // isolated keys so tests never touch real queues
  const workers = startWorkers(connection, prefix);
  const events = new QueueEvents("system", { connection, prefix });
  afterAll(async () => {
    await workers.systemQueue.obliterate({ force: true });
    await events.close();
    await workers.close();
  });

  it("processes a heartbeat end to end", async () => {
    await events.waitUntilReady();
    const job = await workers.systemQueue.add("heartbeat", { kind: "heartbeat", at: new Date().toISOString() });
    await expect(job.waitUntilFinished(events, 10_000)).resolves.toEqual({ ok: true, kind: "heartbeat" });
  });

  it("marks a bad job failed instead of crashing the worker", async () => {
    const bad = await workers.systemQueue.add("x", { kind: "bogus" } as never, { attempts: 1 });
    await expect(bad.waitUntilFinished(events, 10_000)).rejects.toThrow(/Unknown system job kind/);
    const good = await workers.systemQueue.add("heartbeat", { kind: "heartbeat", at: "" });
    await expect(good.waitUntilFinished(events, 10_000)).resolves.toMatchObject({ ok: true });
  });
});
