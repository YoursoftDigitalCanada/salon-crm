// The Knowledge base page, API side (Phase 13; modules/knowledge): GET /kb shows what the AI knows, document by
// document with its chunks and where it came from, the last sync and how the sync stands (queued after a save, synced,
// failed when the AI couldn't read it); the salon's FAQs are added, changed and removed (/kb/faqs), and each save
// reaches the knowledge by itself within seconds. AI_MODE=fake: embeddings come from the local stand-in, which can be
// switched off per salon to play an outage. Owners and managers only; another salon's FAQs are not found.
import { FAKE_EMBED_DOWN } from "../src/modules/knowledge/embeddings";
import { MAX_FAQS } from "../src/modules/knowledge/faq.controller";
import { KnowledgeSyncQueue } from "../src/modules/knowledge/knowledge-sync";
import { KnowledgeService, SEARCH_HIT_MAX_CHARS, SYNCING_KEY } from "../src/modules/knowledge/knowledge.service";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness({ KNOWLEDGE_SYNC_DELAY_MS: "1000" });
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
async function salon() {
  const o = await register(h);
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  return { ...o, tenantId };
}
const overview = (s: { token: string }) => call(h, "GET", "/kb", { token: s.token });
interface Doc {
  title: string;
  source: string;
  chunks: { content: string }[];
}
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 150));
  }
}
const faqDocs = async (s: { token: string }) => ((await overview(s)).body.documents as Doc[]).filter((d) => d.source === "faq");

describe("GET /kb", () => {
  it("shows a new salon's first sync queued, then what the AI knows, by source, with the last sync time", async () => {
    const s = await salon();
    // Signing up queues the salon's first sync (knowledge-sync.ts NEW_SALON).
    const first = await overview(s);
    expect(first.status).toBe(200);
    expect(["queued", "syncing", "synced"]).toContain(first.body.status);

    const before = Date.now();
    expect((await call(h, "POST", "/kb/sync-from-crm", { token: s.token })).status).toBe(200);
    const r = await until(() => overview(s), (x) => x.body.status === "synced");
    expect(r.body).toMatchObject({ status: "synced", failedAt: null, aiUnavailable: false });
    expect(Date.parse(r.body.lastSyncedAt)).toBeGreaterThanOrEqual(before - 1000);
    const sources = (r.body.documents as Doc[]).map((d) => d.source);
    expect(sources).toEqual(expect.arrayContaining(["salon", "branch", "policies"]));
    const policies = (r.body.documents as Doc[]).find((d) => d.source === "policies")!;
    expect(policies.title).toBe("Booking policies");
    expect(policies.chunks[0]!.content).toMatch(/Cancelling: a booking can be cancelled/);
    expect(r.body.counts).toEqual({ documents: r.body.documents.length, chunks: (r.body.documents as Doc[]).reduce((n, d) => n + d.chunks.length, 0) });
  });

  it("shows a sync running on any server (Redis), and forgets it once it lapses", async () => {
    const s = await salon();
    expect((await call(h, "POST", "/kb/sync-from-crm", { token: s.token })).status).toBe(200);
    await until(() => overview(s), (x) => x.body.status === "synced");
    // Another API server's sync of this salon, as it marks it.
    await h.redis.set(SYNCING_KEY + s.tenantId, "1", "EX", 90);
    try {
      expect((await overview(s)).body.status).toBe("syncing");
      expect(await h.app.get(KnowledgeService).isRunning(s.tenantId)).toBe(true);
      expect(await h.redis.ttl(SYNCING_KEY + s.tenantId)).toBeGreaterThan(0);
    } finally {
      await h.redis.del(SYNCING_KEY + s.tenantId);
    }
    expect((await overview(s)).body.status).toBe("synced");
    // A sync here marks it while it runs (with a TTL, so a crash clears it) and clears it after.
    const kn = h.app.get(KnowledgeService);
    const seen: Array<[string | null, number]> = [];
    const spy = jest.spyOn(kn as unknown as { syncNow: (t: string) => Promise<unknown> }, "syncNow").mockImplementationOnce(async () => {
      seen.push([await h.redis.get(SYNCING_KEY + s.tenantId), await h.redis.ttl(SYNCING_KEY + s.tenantId)]);
      return { documents: 0, chunks: 0, embedded: 0, removed: 0 };
    });
    try {
      await kn.sync(s.tenantId);
    } finally {
      spy.mockRestore();
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]![0]).toBe("1");
    expect(seen[0]![1]).toBeGreaterThan(0);
    expect(seen[0]![1]).toBeLessThanOrEqual(90);
    expect(await h.redis.exists(SYNCING_KEY + s.tenantId)).toBe(0);
  });

  it("counts only this salon's queued syncs", async () => {
    const s = await salon();
    const other = await salon();
    const sq = h.app.get(KnowledgeSyncQueue);
    await until(() => sq.waiting(other.tenantId), (n) => n === 0);
    await sq.kick(s.tenantId);
    expect(await sq.waiting(s.tenantId)).toBeGreaterThanOrEqual(1);
    expect(await sq.waiting(other.tenantId)).toBe(0);
  });

  it("says the last sync failed when the AI couldn't read the salon, and the previous knowledge stays shown", async () => {
    const s = await salon();
    // First the sync sign-up queued (it runs within KNOWLEDGE_SYNC_DELAY_MS), so no sync of this salon is left to
    // land after `ok` is read and move "last synced" (the flake this test once had: see the next test).
    const first = await until(() => overview(s), (x) => x.body.status === "synced" && x.body.lastSyncedAt !== null);
    expect(first.body.status).toBe("synced");
    expect((await call(h, "POST", "/kb/sync-from-crm", { token: s.token })).status).toBe(200);
    const ok = await until(() => overview(s), (x) => x.body.status === "synced");
    expect(ok.body.status).toBe("synced");
    expect(await h.app.get(KnowledgeSyncQueue).waiting(s.tenantId)).toBe(0);
    await h.redis.set(FAKE_EMBED_DOWN + s.tenantId, "1");
    try {
      // A new FAQ needs embedding, which is down.
      await q("INSERT INTO faq_entries (tenant_id, question, answer) VALUES ($1, 'Do you have parking?', 'Yes, behind the salon.')", [s.tenantId]);
      expect((await call(h, "POST", "/kb/sync-from-crm", { token: s.token })).status).toBe(503);
      const r = await overview(s);
      expect(r.body).toMatchObject({ status: "failed", aiUnavailable: true, failedAt: expect.any(String), lastSyncedAt: ok.body.lastSyncedAt });
      expect(r.body.counts).toEqual(ok.body.counts);
    } finally {
      await h.redis.del(FAKE_EMBED_DOWN + s.tenantId);
    }
    expect((await call(h, "POST", "/kb/sync-from-crm", { token: s.token })).status).toBe(200);
    const back = await overview(s);
    expect(back.body).toMatchObject({ status: "synced", failedAt: null });
    expect(back.body.documents.filter((d: Doc) => d.source === "faq").map((d: Doc) => d.title)).toEqual(["Do you have parking?"]);
  });

  it("never says synced while a queued sync has been taken by the worker but hasn't started yet", async () => {
    // The race behind the flake above: a job BullMQ has moved to active, before the knowledge sync inside it marks the
    // salon as syncing. Made wide here: the worker's sync waits 1.5 s before it starts.
    const kn = h.app.get(KnowledgeService);
    const real = kn.sync.bind(kn);
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const spy = jest.spyOn(kn, "sync").mockImplementationOnce(async (tenantId: string) => {
      entered = true;
      await Promise.race([gate, new Promise((r) => setTimeout(r, 1500))]);
      return real(tenantId);
    });
    try {
      const s = await salon(); // sign-up queues this salon's first sync
      await until(async () => entered, (e) => e, 10_000);
      expect(entered).toBe(true);
      const during = await overview(s);
      expect(during.body.status).not.toBe("synced");
      expect(["queued", "syncing"]).toContain(during.body.status);
      release();
      const after = await until(() => overview(s), (x) => x.body.status === "synced");
      expect(after.body.status).toBe("synced");
      expect(after.body.lastSyncedAt).not.toBeNull();
    } finally {
      release();
      spy.mockRestore();
    }
  });
});

describe("FAQs", () => {
  it("adds, changes and removes FAQs; each save reaches the knowledge by itself; every change is audited", async () => {
    const s = await salon();
    const add = await call(h, "POST", "/kb/faqs", { token: s.token, body: { question: "  Do you have parking? ", answer: "Yes, free parking behind the salon." } });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ question: "Do you have parking?", answer: "Yes, free parking behind the salon.", isActive: true });
    expect((await call(h, "GET", "/kb/faqs", { token: s.token })).body.data).toEqual([expect.objectContaining({ id: add.body.id, question: "Do you have parking?" })]);
    const added = await until(() => faqDocs(s), (d) => d.length === 1);
    expect(added[0]!.chunks[0]!.content).toBe("Question: Do you have parking?\nAnswer: Yes, free parking behind the salon.");

    const edit = await call(h, "PATCH", `/kb/faqs/${add.body.id}`, { token: s.token, body: { answer: "Yes, two free spots." } });
    expect(edit.status).toBe(200);
    await until(() => faqDocs(s), (d) => d[0]?.chunks[0]?.content.endsWith("two free spots.") ?? false);
    expect((await faqDocs(s))[0]!.chunks[0]!.content).toBe("Question: Do you have parking?\nAnswer: Yes, two free spots.");

    // An inactive FAQ stays listed but the AI no longer knows it.
    expect((await call(h, "PATCH", `/kb/faqs/${add.body.id}`, { token: s.token, body: { isActive: false } })).body.isActive).toBe(false);
    expect(await until(() => faqDocs(s), (d) => d.length === 0)).toEqual([]);
    expect((await call(h, "PATCH", `/kb/faqs/${add.body.id}`, { token: s.token, body: { isActive: true } })).status).toBe(200);
    await until(() => faqDocs(s), (d) => d.length === 1);

    expect((await call(h, "DELETE", `/kb/faqs/${add.body.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "GET", "/kb/faqs", { token: s.token })).body.data).toEqual([]);
    const [row] = await q("SELECT deleted_at FROM faq_entries WHERE id = $1", [add.body.id]);
    expect(row.deleted_at).toBeInstanceOf(Date);
    expect(await until(() => faqDocs(s), (d) => d.length === 0)).toEqual([]);
    expect((await call(h, "DELETE", `/kb/faqs/${add.body.id}`, { token: s.token })).status).toBe(404);
    expect((await q("SELECT action FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'faq.%' ORDER BY created_at", [s.tenantId])).map((r) => r.action)).toEqual([
      "faq.create",
      "faq.update",
      "faq.update",
      "faq.update",
      "faq.delete",
    ]);
  });

  it("refuses a question or answer that is too short or too long", async () => {
    const s = await salon();
    const bad: Array<[Record<string, unknown>, string]> = [
      [{ question: "Hi", answer: "Hello there" }, "question"],
      [{ question: "x".repeat(301), answer: "Hello there" }, "question"],
      [{ question: "Open Sunday?", answer: "No" }, "answer"],
      [{ question: "Open Sunday?", answer: "x".repeat(2001) }, "answer"],
      [{ question: "Open Sunday?", answer: "Yes, 10 to 6", isActive: "yes" }, "isActive"],
    ];
    for (const [body, field] of bad) {
      const r = await call(h, "POST", "/kb/faqs", { token: s.token, body });
      expect([field, r.status, Object.keys(r.body.error?.fields ?? {})]).toEqual([field, 400, [field]]);
    }
    const ok = await call(h, "POST", "/kb/faqs", { token: s.token, body: { question: "Open Sunday?", answer: "Yes, 10 to 6" } });
    expect((await call(h, "PATCH", `/kb/faqs/${ok.body.id}`, { token: s.token, body: {} })).status).toBe(400);
    expect((await call(h, "PATCH", `/kb/faqs/${ok.body.id}`, { token: s.token, body: { answer: "x".repeat(2001) } })).status).toBe(400);
    expect(await q("SELECT count(*)::int AS n FROM faq_entries WHERE tenant_id = $1", [s.tenantId])).toEqual([{ n: 1 }]);
    // The longest allowed: a 300-character question, a 2000-character answer.
    expect((await call(h, "POST", "/kb/faqs", { token: s.token, body: { question: "q".repeat(300), answer: "a".repeat(2000) } })).status).toBe(201);
  });

  it("keeps at most 200 FAQs per salon (removed ones don't count)", async () => {
    const s = await salon();
    await q("INSERT INTO faq_entries (tenant_id, question, answer) SELECT $1, 'Question ' || g, 'Answer ' || g FROM generate_series(1, $2::int) g", [s.tenantId, MAX_FAQS]);
    const over = await call(h, "POST", "/kb/faqs", { token: s.token, body: { question: "One more?", answer: "No room." } });
    expect(over.status).toBe(409);
    expect(over.body.error).toMatchObject({ code: "FAQ_LIMIT", details: { limit: 200 } });
    expect(await q("SELECT count(*)::int AS n FROM faq_entries WHERE tenant_id = $1", [s.tenantId])).toEqual([{ n: 200 }]);
    await q("UPDATE faq_entries SET deleted_at = now() WHERE id = (SELECT id FROM faq_entries WHERE tenant_id = $1 LIMIT 1)", [s.tenantId]);
    expect((await call(h, "POST", "/kb/faqs", { token: s.token, body: { question: "One more?", answer: "Now there is room." } })).status).toBe(201);
    // Another salon has its own 200.
    const other = await salon();
    expect((await call(h, "POST", "/kb/faqs", { token: other.token, body: { question: "Parking?", answer: "Behind the salon." } })).status).toBe(201);
  });

  it("the AI's search hands back at most 2000 characters per hit, even for an older, longer FAQ", async () => {
    const s = await salon();
    const long = "Parking is free behind the salon. ".repeat(100);
    await q("INSERT INTO faq_entries (tenant_id, question, answer) VALUES ($1, 'Where do I park?', $2)", [s.tenantId, long]);
    const r = await h.app.get(KnowledgeService).search(s.tenantId, "where do I park?");
    expect(r.status).toBe("ok");
    const text = (r as { chunks: { text: string }[] }).chunks[0]!.text;
    expect(text).toHaveLength(SEARCH_HIT_MAX_CHARS);
    expect(text.endsWith("…")).toBe(true);
    expect(long.startsWith(text.slice(0, -1))).toBe(true);
  });

  it("is for owners and managers: the front desk and staff are refused", async () => {
    const s = await salon();
    const faq = await call(h, "POST", "/kb/faqs", { token: s.token, body: { question: "Open Sunday?", answer: "Yes, 10 to 6" } });
    const manager = await joinAs(h, s.token, "manager");
    expect((await call(h, "GET", "/kb", { token: manager.token })).status).toBe(200);
    expect((await call(h, "PATCH", `/kb/faqs/${faq.body.id}`, { token: manager.token, body: { answer: "Yes, 11 to 5" } })).status).toBe(200);
    for (const role of ["receptionist", "staff"]) {
      const m = await joinAs(h, s.token, role);
      expect([role, (await call(h, "GET", "/kb", { token: m.token })).status]).toEqual([role, 403]);
      expect([role, (await call(h, "GET", "/kb/faqs", { token: m.token })).status]).toEqual([role, 403]);
      expect([role, (await call(h, "POST", "/kb/faqs", { token: m.token, body: { question: "Open late?", answer: "Until 9" } })).status]).toEqual([role, 403]);
      expect([role, (await call(h, "DELETE", `/kb/faqs/${faq.body.id}`, { token: m.token })).status]).toEqual([role, 403]);
    }
    expect((await call(h, "GET", "/kb")).status).toBe(401);
  });

  it("another salon gets 404 for the salon's FAQs, and never sees its knowledge", async () => {
    const s = await salon();
    const outsider = await salon();
    const faq = await call(h, "POST", "/kb/faqs", { token: s.token, body: { question: "Open Sunday?", answer: "Yes, 10 to 6" } });
    await expectIsolated(h, outsider.token, [
      { method: "PATCH", url: `/kb/faqs/${faq.body.id}`, body: { answer: "Closed" } },
      { method: "DELETE", url: `/kb/faqs/${faq.body.id}` },
    ]);
    expect((await call(h, "GET", "/kb/faqs", { token: outsider.token })).body.data).toEqual([]);
    expect(await faqDocs(outsider)).toEqual([]);
    expect(await q("SELECT answer, deleted_at FROM faq_entries WHERE id = $1", [faq.body.id])).toEqual([{ answer: "Yes, 10 to 6", deleted_at: null }]);
  });
});
