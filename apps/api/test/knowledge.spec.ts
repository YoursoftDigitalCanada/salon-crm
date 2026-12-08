// The salon's knowledge base, built from its CRM and searched by the AI (PLAN.md review log #74 step 5): what goes in,
// that a sync is idempotent (unchanged text isn't embedded again), that it follows saves of services, hours and
// booking rules by itself, that an embedding outage changes nothing and never breaks a save, that searching finds the
// right facts and says plainly when there are none, that one salon never sees another's, and who may sync on demand.
// AI_MODE=fake: embeddings come from the local stand-in (modules/knowledge/embeddings.ts), which counts what it embeds
// per salon and can be switched off per salon.
import { Prisma, withTenant } from "@salon/db";
import { FAKE_EMBED_COUNT, FAKE_EMBED_DOWN } from "../src/modules/knowledge/embeddings";
import { ChunkingService } from "../src/modules/knowledge/chunking";
import { CRM_KNOWLEDGE_BASE, KnowledgeService } from "../src/modules/knowledge/knowledge.service";
import { KnowledgeSyncQueue } from "../src/modules/knowledge/knowledge-sync";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, joinAs, openHarness, register, testEnv } from "./support";

let h: Harness;
beforeAll(async () => {
  // A short debounce, and a search time limit that a busy test database keeps to.
  h = await openHarness({ KNOWLEDGE_SYNC_DELAY_MS: "1000", REALTIME_RAG_TIMEOUT_MS: "2000" });
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const ks = () => h.app.get(KnowledgeService);
const sync = (s: { token: string }) => call(h, "POST", "/kb/sync-from-crm", { token: s.token });
const embedded = async (tenantId: string) => Number((await h.redis.get(FAKE_EMBED_COUNT + tenantId)) ?? 0);

/** The salon's knowledge: each document's key and its chunks' text, with the embedding's id and model. */
async function kb(tenantId: string) {
  return q(
    `SELECT d.source_url AS key, d.source_type, d.title, c.ordinal, c.content, e.id AS embedding_id, e.model, e.dimensions
       FROM knowledge_documents d JOIN knowledge_bases b ON b.id = d.knowledge_base_id
       LEFT JOIN knowledge_chunks c ON c.document_id = d.id LEFT JOIN knowledge_embeddings e ON e.chunk_id = c.id
      WHERE d.tenant_id = $1 ORDER BY d.source_url, c.ordinal`,
    [tenantId],
  ) as Promise<Array<{ key: string; source_type: string; title: string; ordinal: number; content: string; embedding_id: string | null; model: string; dimensions: number }>>;
}
const text = async (tenantId: string, key: string) => (await kb(tenantId)).filter((r) => r.key === key).map((r) => r.content).join("\n");

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 150));
  }
}
/** Waits until the salon's queued syncs have run (the knowledge stops changing for a while). */
async function settled(tenantId: string) {
  let last = "";
  for (let i = 0; i < 80; i++) {
    const now = JSON.stringify(await kb(tenantId));
    if (now === last && now !== "[]") return;
    last = now;
    await new Promise((r) => setTimeout(r, 400));
  }
}
const faq = (tenantId: string, question: string, answer: string, active = true) =>
  q("INSERT INTO faq_entries (tenant_id, question, answer, is_active) VALUES ($1, $2, $3, $4) RETURNING id", [tenantId, question, answer, active]).then((r) => r[0].id as string);
async function policy(s: Salon, over: Record<string, unknown>) {
  const { id: _i, tenantId: _t, createdAt: _c, updatedAt: _u, ...rest } = (await call(h, "GET", "/booking-settings", { token: s.token })).body;
  const r = await call(h, "PUT", "/booking-settings", { token: s.token, body: { ...rest, ...over } });
  expect(r.status).toBe(200);
}
const mainBranch = async (s: Salon) => (await call(h, "GET", "/branches", { token: s.token })).body.data[0] as { id: string; name: string };

describe("knowledge base from the CRM", () => {
  it("is built from the salon's services, hours, address, policies and active FAQs, chunked and embedded once each", async () => {
    const s = await salonIn(h);
    await settled(s.tenantId);
    await faq(s.tenantId, "Is there parking?", "Yes, free parking behind the salon.");
    await faq(s.tenantId, "Do you sell gift cards?", "Not any more.", false);
    const r = await sync(s);
    expect(r.status).toBe(200);
    // Salon, its branch, three services, the booking policies and the one active FAQ.
    expect(r.body).toMatchObject({ status: "done", documents: 7, chunks: 7, removed: 0 });

    const rows = await kb(s.tenantId);
    const keys = rows.map((x) => x.key);
    expect(keys).toHaveLength(7);
    expect(keys).toEqual(expect.arrayContaining(["crm:salon", `crm:branch:${(await mainBranch(s)).id}`, `crm:service:${s.svc.cut}`, `crm:service:${s.svc.colour}`, `crm:service:${s.svc.yoga}`, "crm:policies", expect.stringMatching(/^faq:/)]));
    // The services a new salon starts with that nobody does yet aren't bookable, so they aren't in the knowledge.
    // Every chunk has its one embedding, 1536 numbers, from the (stand-in) model.
    expect(rows.every((x) => x.embedding_id && x.dimensions === 1536 && x.model === "fake-text-embedding-3-small")).toBe(true);
    expect((await q("SELECT name FROM knowledge_bases WHERE tenant_id = $1", [s.tenantId])).map((x) => x.name)).toEqual([CRM_KNOWLEDGE_BASE]);

    const colour = await text(s.tenantId, `crm:service:${s.svc.colour}`);
    expect(colour).toContain("Service: Colour.");
    expect(colour).toContain("Duration: 1 hour.");
    expect(colour).toMatch(/Price: .*2,000\.00\./);
    // Bela does it at her own price.
    expect(colour).toMatch(/With Bela: .*2,500\.00\./);
    const branch = await text(s.tenantId, `crm:branch:${(await mainBranch(s)).id}`);
    expect(branch).toContain("Opening hours (time zone Asia/Kolkata):");
    expect(branch).toContain("Sunday: closed");
    expect(branch).toMatch(/Monday: open \d\d:\d\d to \d\d:\d\d/);
    expect(await text(s.tenantId, "crm:salon")).toMatch(/Online booking page: http.*\/[a-z0-9-]+$/m);
    const policies = await text(s.tenantId, "crm:policies");
    expect(policies).toContain("a booking can be cancelled up to 4 hours before it starts");
    expect(policies).toContain("Deposit: no deposit is taken when booking.");
    expect(rows.find((x) => x.key.startsWith("faq:"))!.content).toBe("Question: Is there parking?\nAnswer: Yes, free parking behind the salon.");
    expect(rows.some((x) => x.content.includes("gift cards"))).toBe(false);
  });

  it("a second sync with nothing changed embeds nothing and keeps every row", async () => {
    const s = await salonIn(h);
    await settled(s.tenantId);
    expect((await sync(s)).status).toBe(200);
    const before = await kb(s.tenantId);
    const count = await embedded(s.tenantId);
    const again = await sync(s);
    expect(again.body).toMatchObject({ embedded: 0, removed: 0, documents: before.length });
    expect(await kb(s.tenantId)).toEqual(before);
    expect(await embedded(s.tenantId)).toBe(count);
  });

  it("follows saves by itself: a new price, a deleted service, new hours with a break, a closure and a new cancel window", async () => {
    const s = await salonIn(h);
    await settled(s.tenantId);
    const count = await embedded(s.tenantId);
    const before = await kb(s.tenantId);

    expect((await call(h, "PATCH", `/services/${s.svc.cut}`, { token: s.token, body: { price: "650" } })).status).toBe(200);
    const cut = await until(() => text(s.tenantId, `crm:service:${s.svc.cut}`), (t) => t.includes("650.00"));
    expect(cut).toMatch(/Price: .*650\.00\./);
    await settled(s.tenantId);
    // Only the changed service was embedded again; every other chunk is the same row as before.
    expect(await embedded(s.tenantId)).toBe(count + 1);
    const after = await kb(s.tenantId);
    for (const r of before.filter((x) => x.key !== `crm:service:${s.svc.cut}`)) expect(after).toContainEqual(r);

    expect((await call(h, "DELETE", `/services/${s.svc.yoga}`, { token: s.token })).status).toBeLessThan(300);
    await until(() => kb(s.tenantId), (rows) => !rows.some((r) => r.key === `crm:service:${s.svc.yoga}`));
    expect((await q("SELECT count(*)::int AS n FROM knowledge_documents WHERE tenant_id = $1 AND source_url = $2", [s.tenantId, `crm:service:${s.svc.yoga}`]))[0].n).toBe(0);

    const b = await mainBranch(s);
    const days = [0, 1, 2, 3, 4, 5, 6].map((weekday) =>
      weekday === 0 || weekday === 1 ? { weekday, isClosed: true } : { weekday, isClosed: false, openTime: "09:00", closeTime: "18:00", breakStart: "13:00", breakEnd: "14:00" },
    );
    expect((await call(h, "PUT", `/branches/${b.id}/hours`, { token: s.token, body: { days } })).status).toBe(200);
    const next = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    expect((await call(h, "POST", "/closures", { token: s.token, body: { startsOn: next, endsOn: next, reason: "Staff training" } })).status).toBe(201);
    const hours = await until(() => text(s.tenantId, `crm:branch:${b.id}`), (t) => t.includes("Staff training"));
    expect(hours).toContain("Monday: closed");
    expect(hours).toContain("Tuesday: open 09:00 to 18:00, closed for a break 13:00 to 14:00");
    expect(hours).toContain(`Closed on ${next} (Staff training)`);

    await policy(s, { cancelWindowH: 24 });
    expect(await until(() => text(s.tenantId, "crm:policies"), (t) => t.includes("up to 24 hours"))).toContain("a booking can be cancelled up to 24 hours before it starts");
  });

  it("an embedding outage never breaks a save and changes nothing; the next sync catches up", async () => {
    const s = await salonIn(h);
    await settled(s.tenantId);
    const before = await kb(s.tenantId);
    await h.redis.set(FAKE_EMBED_DOWN + s.tenantId, "1");
    try {
      expect((await call(h, "PATCH", `/services/${s.svc.colour}`, { token: s.token, body: { price: "2200" } })).status).toBe(200);
      expect((await call(h, "DELETE", `/services/${s.svc.yoga}`, { token: s.token })).status).toBeLessThan(300);
      const r = await sync(s);
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe("AI_UNAVAILABLE");
      await new Promise((res) => setTimeout(res, 1000)); // the queued sync ran and failed too
      expect(await kb(s.tenantId)).toEqual(before);
      // The previous knowledge is still there to answer: an FAQ asked word for word needs no embedding.
      await faq(s.tenantId, "Do you do bridal makeup?", "Yes, book a trial first.");
      expect(await ks().search(s.tenantId, "do you do bridal makeup?")).toMatchObject({ status: "ok", chunks: [{ sourceType: "faq", relevanceScore: 1, text: "Yes, book a trial first." }] });
      // A search that needs an embedding says it failed (the tool then says "temporarily unavailable").
      expect(await ks().search(s.tenantId, "colour price")).toEqual({ status: "failed" });
    } finally {
      await h.redis.del(FAKE_EMBED_DOWN + s.tenantId);
    }
    const r = await sync(s);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ removed: 1 });
    expect(await text(s.tenantId, `crm:service:${s.svc.colour}`)).toMatch(/Price: .*2,200\.00\./);
  });

  it("finds the right facts, an exact FAQ first, and answers honestly when there is nothing", async () => {
    const s = await salonIn(h);
    await settled(s.tenantId);
    await faq(s.tenantId, "Is there parking?", "Yes, free parking behind the salon.");
    expect((await sync(s)).status).toBe(200);

    const colour = await ks().search(s.tenantId, "Colour price");
    expect(colour.status).toBe("ok");
    const chunks = (colour as { chunks: Array<{ sourceId: string; sourceName: string; sourceType: string; relevanceScore: number; text: string }> }).chunks;
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.length).toBeLessThanOrEqual(3);
    expect(chunks[0]).toMatchObject({ sourceName: "Colour", sourceType: "crm" });
    expect(chunks.every((c, i) => c.relevanceScore >= 0.2 && (i === 0 || c.relevanceScore <= chunks[i - 1]!.relevanceScore))).toBe(true);
    expect(await ks().search(s.tenantId, "  is THERE parking?  ")).toMatchObject({ status: "ok", chunks: [{ sourceType: "faq", sourceName: "Is there parking?", relevanceScore: 1 }] });
    // Nothing near enough: an empty answer, not a guess.
    expect(await ks().search(s.tenantId, "zxqv wombat")).toEqual({ status: "ok", chunks: [] });
  });

  it("a new salon's knowledge is built at sign-up, without anything else saved", async () => {
    const o = await register(h);
    const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
    const rows = await until(() => kb(tenantId), (r) => r.some((x) => x.key === "crm:policies"));
    expect(rows.some((x) => x.key === "crm:salon")).toBe(true);
  });

  it("with no knowledge (or none of the current model) a search answers none, honestly, and asks for a sync", async () => {
    const s = await salonIn(h);
    await settled(s.tenantId);
    const sq = h.app.get(KnowledgeSyncQueue);

    await q("DELETE FROM knowledge_bases WHERE tenant_id = $1", [s.tenantId]);
    expect(await ks().search(s.tenantId, "opening hours")).toEqual({ status: "none" });
    expect(await sq.waiting(s.tenantId)).toBe(1);
    await until(() => kb(s.tenantId), (r) => r.some((x) => x.key === "crm:policies"));
    expect((await ks().search(s.tenantId, "Colour price")).status).toBe("ok");

    // Vectors made by another model can't be compared with this one's: as good as none, and rebuilt.
    await q("UPDATE knowledge_embeddings SET model = 'text-embedding-ada-002' WHERE tenant_id = $1", [s.tenantId]);
    expect(await ks().search(s.tenantId, "Colour price")).toEqual({ status: "none" });
    expect(await sq.waiting(s.tenantId)).toBe(1);
    const rebuilt = await until(() => kb(s.tenantId), (r) => r.length > 0 && r.every((x) => x.model === "fake-text-embedding-3-small"));
    expect(rebuilt.every((x) => x.model === "fake-text-embedding-3-small")).toBe(true);
    const again = (await ks().search(s.tenantId, "Colour price")) as { status: string; chunks: Array<{ sourceName: string }> };
    expect(again.status).toBe("ok");
    expect(again.chunks[0]!.sourceName).toBe("Colour");
  });

  it("saves in one window share one queued sync, and the window is at least a second", async () => {
    const s = await salonIn(h);
    await settled(s.tenantId);
    const sq = h.app.get(KnowledgeSyncQueue);
    for (const price of ["510", "520", "530"]) expect((await call(h, "PATCH", `/services/${s.svc.cut}`, { token: s.token, body: { price } })).status).toBe(200);
    expect(await sq.waiting(s.tenantId)).toBeLessThanOrEqual(2); // two at most if the saves straddle a window's end
    expect(await until(() => text(s.tenantId, `crm:service:${s.svc.cut}`), (t) => t.includes("530.00"))).toContain("530.00");
    expect(() => testEnv({ KNOWLEDGE_SYNC_DELAY_MS: "0" })).toThrow(/KNOWLEDGE_SYNC_DELAY_MS/);
    expect(() => testEnv({ KNOWLEDGE_SYNC_DELAY_MS: "999" })).toThrow(/KNOWLEDGE_SYNC_DELAY_MS/);
    expect(testEnv({ KNOWLEDGE_SYNC_DELAY_MS: "1000" }).KNOWLEDGE_SYNC_DELAY_MS).toBe(1000);
  });

  it("finds a salon's own matches when many salons hold the very same text, without the shared vector index", async () => {
    const s = await salonIn(h);
    await settled(s.tenantId);
    const policies = (await kb(s.tenantId)).find((r) => r.key === "crm:policies")!;
    // 60 other salons, each with 5 chunks of exactly this salon's policy text (so as near the query as its own).
    const others = (await q("INSERT INTO tenants (name, slug) SELECT 'KB neighbour', 'kbn-' || md5(gen_random_uuid()::text) FROM generate_series(1, 60) RETURNING id")).map((r) => r.id as string);
    const vec = (await q("SELECT e.embedding::text AS v FROM knowledge_embeddings e WHERE e.id = $1", [policies.embedding_id]))[0].v as string;
    try {
      await q(
        `WITH t AS (SELECT unnest($1::uuid[]) AS tenant_id),
              b AS (INSERT INTO knowledge_bases (tenant_id, name) SELECT tenant_id, 'Other' FROM t RETURNING id, tenant_id),
              d AS (INSERT INTO knowledge_documents (tenant_id, knowledge_base_id, title, source_type, content, status)
                    SELECT b.tenant_id, b.id, 'Booking policies', 'crm', $2, 'completed' FROM b, generate_series(1, 5) RETURNING id, tenant_id),
              c AS (INSERT INTO knowledge_chunks (tenant_id, document_id, ordinal, content) SELECT tenant_id, id, 0, $2 FROM d RETURNING id, tenant_id)
         INSERT INTO knowledge_embeddings (tenant_id, chunk_id, model, dimensions, embedding) SELECT tenant_id, id, 'fake-text-embedding-3-small', 1536, $3::vector FROM c`,
        [others, policies.content, vec],
      );
      const found = (await ks().search(s.tenantId, policies.content)) as { status: string; chunks: Array<{ knowledgeBaseId: string; sourceName: string; text: string; relevanceScore: number }> };
      expect(found.status).toBe("ok");
      expect(found.chunks[0]).toMatchObject({ sourceName: "Booking policies", text: policies.content });
      expect(found.chunks[0]!.relevanceScore).toBeCloseTo(1, 5);
      const own = (await q("SELECT id FROM knowledge_bases WHERE tenant_id = $1", [s.tenantId])).map((r) => r.id);
      expect(found.chunks.every((c) => own.includes(c.knowledgeBaseId))).toBe(true);

      // The per-salon query never goes through the HNSW index, even when the planner is told to prefer indexes.
      const plan = await withTenant(h.prisma, s.tenantId, async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
        return tx.$queryRaw<Array<{ "QUERY PLAN": string }>>(Prisma.sql`EXPLAIN ${ks().vectorQuery(s.tenantId, "fake-text-embedding-3-small", vec)}`);
      });
      const text = plan.map((r) => r["QUERY PLAN"]).join("\n");
      expect(text).not.toContain("knowledge_embeddings_embedding_hnsw_idx");
    } finally {
      await q("DELETE FROM knowledge_bases WHERE tenant_id = ANY($1::uuid[])", [others]);
      await q("DELETE FROM tenants WHERE id = ANY($1::uuid[])", [others]);
    }
  });

  it("follows a payment account being connected (deposits), only lists the booking page when there is one, and closures by the branch's own date", async () => {
    const s = await salonIn(h);
    await settled(s.tenantId);
    await policy(s, { depositMode: "percent", depositValue: "20" });
    await settled(s.tenantId);
    expect(await text(s.tenantId, "crm:policies")).toContain("Deposit: no deposit is taken when booking.");
    const keys = { provider: "stripe", secretKey: `sk_test_kb${Date.now()}abcdefgh`, webhookSecret: `whsec_kb${Date.now()}abcdefgh` };
    expect((await call(h, "PUT", "/payments/connection", { token: s.token, body: keys })).status).toBe(200);
    expect(await until(() => text(s.tenantId, "crm:policies"), (t) => t.includes("20%"))).toContain("Deposit: booking takes a deposit of 20% of the price");

    // Closures: one that ended yesterday where the branch is is gone; one ending today there is listed.
    const b = (await q("SELECT id, timezone FROM branches WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC, created_at LIMIT 1", [s.tenantId]))[0];
    const local = (offsetDays: number) => new Intl.DateTimeFormat("en-CA", { timeZone: b.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + offsetDays * 86_400_000));
    await q("INSERT INTO closures (tenant_id, branch_id, starts_on, ends_on, reason) VALUES ($1, $2, $3, $3, 'Yesterday off'), ($1, $2, $4, $4, 'Today off')", [s.tenantId, b.id, local(-1), local(0)]);
    await q("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, 'bookings') WHERE id = $1", [s.tenantId]);
    expect((await sync(s)).status).toBe(200);
    const hours = await text(s.tenantId, `crm:branch:${b.id}`);
    expect(hours).toContain(`Closed on ${local(0)} (Today off)`);
    expect(hours).not.toContain("Yesterday off");
    expect(await text(s.tenantId, "crm:salon")).not.toContain("Online booking page");
  });

  it("one salon never sees another's knowledge, through search or the database", async () => {
    const a = await salonIn(h);
    const b = await salonIn(h);
    const deluxe = await call(h, "POST", "/services", { token: a.token, body: { name: "Balayage Deluxe", durationMin: 90, price: "4000" } });
    expect(deluxe.status).toBe(201);
    expect((await call(h, "PUT", `/staff/${a.staff[0]}/services`, { token: a.token, body: { services: [{ serviceId: a.svc.cut }, { serviceId: deluxe.body.id }] } })).status).toBe(200);
    await settled(a.tenantId);
    await settled(b.tenantId);
    expect((await sync(a)).status).toBe(200);
    expect((await sync(b)).status).toBe(200);
    expect((await ks().search(a.tenantId, "Balayage Deluxe")) as { chunks: Array<{ sourceName: string }> }).toMatchObject({ status: "ok", chunks: [{ sourceName: "Balayage Deluxe" }] });

    const bDocs = (await q("SELECT id FROM knowledge_documents WHERE tenant_id = $1", [b.tenantId])).map((r) => r.id);
    const found = (await ks().search(b.tenantId, "Balayage Deluxe")) as { status: string; chunks: Array<{ sourceId: string; text: string }> };
    expect(found.status).toBe("ok");
    expect(found.chunks.every((c) => bDocs.includes(c.sourceId) && !c.text.includes("Balayage"))).toBe(true);

    // Row-level security: as salon B, salon A's knowledge rows don't exist, even when asked for by id.
    const seen = await withTenant(h.prisma, b.tenantId, async (tx) => ({
      embeddings: (await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM knowledge_embeddings WHERE tenant_id = ${a.tenantId}::uuid`)[0]!.n,
      chunks: await tx.knowledgeChunk.count({ where: { tenantId: a.tenantId } }),
      documents: await tx.knowledgeDocument.count({ where: { tenantId: a.tenantId } }),
      bases: await tx.knowledgeBase.count({ where: { tenantId: a.tenantId } }),
    }));
    expect(seen).toEqual({ embeddings: 0, chunks: 0, documents: 0, bases: 0 });
    // And B's sync left A's knowledge as it was.
    expect((await kb(a.tenantId)).some((r) => r.content.includes("Balayage Deluxe"))).toBe(true);
  });

  it("only owners and managers (settings.manage) may sync on demand; signed out, refused", async () => {
    const s = await salonIn(h);
    const manager = await joinAs(h, s.token, "manager");
    const desk = await joinAs(h, s.token, "receptionist");
    const staff = await joinAs(h, s.token, "staff");
    expect((await sync(manager)).status).toBe(200);
    expect((await sync(desk)).status).toBe(403);
    expect((await sync(staff)).status).toBe(403);
    expect((await call(h, "POST", "/kb/sync-from-crm")).status).toBe(401);
    expect((await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'knowledge.synced'", [s.tenantId]))[0].n).toBe(1);
  });
});

describe("knowledge base edge cases", () => {
  it("leaves no words out: not a long text's last sentence, nor text between chunks cut short at a sentence end", () => {
    const c = new ChunkingService();
    const lost = (sentences: string[], label: (s: string) => string) => {
      const chunks = c.chunk(sentences.join(" ")).map((x) => x.chunkText);
      return sentences.map(label).filter((l) => !chunks.some((t) => t.includes(l)));
    };
    // A ~2000-character service description of short sentences: its last sentence must be in a chunk.
    expect(lost(Array.from({ length: 70 }, (_, i) => `Step ${String(i).padStart(2, "0")} keeps hair soft.`), (s) => s)).toEqual([]);
    // Long sentences (~280 chars): the text between one chunk's last full sentence and the next chunk's start.
    expect(lost(Array.from({ length: 10 }, (_, i) => `Fact ${String(i).padStart(2, "0")}: ${"the treatment uses a gentle formula that suits every hair type and leaves it soft".padEnd(280, " x")}.`), (s) => s.slice(0, 7))).toEqual([]);
  });

  it("a service with the longest name and description is cut into ordered chunks under 1000 characters, each embedded, and a shorter one later leaves no stale chunk", async () => {
    const s = await salonIn(h);
    await settled(s.tenantId);
    const name = `Keratin ${"Smoothing ".repeat(12)}`.trim().slice(0, 120);
    // 2000 characters (the most a description takes) of numbered sentences; one has a word nothing else has.
    const sentences = Array.from({ length: 60 }, (_, i) => `Step ${String(i).padStart(2, "0")} keeps hair soft.`);
    sentences[5] = "Start with zanzibarite serum.";
    const description = sentences.join(" ").slice(0, 2000);
    expect(description.length).toBeLessThanOrEqual(2000);
    const made = await call(h, "POST", "/services", { token: s.token, body: { name, durationMin: 120, price: "6000", description } });
    expect(made.status).toBe(201);
    expect((await call(h, "PUT", `/staff/${s.staff[0]}/services`, { token: s.token, body: { services: [{ serviceId: s.svc.cut }, { serviceId: made.body.id }] } })).status).toBe(200);
    expect((await sync(s)).status).toBe(200);

    const key = `crm:service:${made.body.id}`;
    const rows = (await kb(s.tenantId)).filter((r) => r.key === key);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.map((r) => r.ordinal)).toEqual(rows.map((_, i) => i));
    expect(rows.every((r) => r.content.length <= 1000 && r.embedding_id !== null)).toBe(true);
    expect(rows[0]!.title).toBe(name);
    expect(rows[0]!.content).toContain(`Service: ${name}.`);
    expect(rows.filter((r) => r.content.includes("zanzibarite"))).not.toHaveLength(0);

    // Shortened to one line: one chunk, the extra ones gone with their vectors.
    expect((await call(h, "PATCH", `/services/${made.body.id}`, { token: s.token, body: { description: "A smoothing treatment." } })).status).toBe(200);
    expect((await sync(s)).status).toBe(200);
    const after = (await kb(s.tenantId)).filter((r) => r.key === key);
    expect(after.map((r) => r.ordinal)).toEqual([0]);
    expect((await q("SELECT count(*)::int AS n FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id WHERE d.tenant_id = $1 AND d.source_url = $2", [s.tenantId, key]))[0].n).toBe(1);
    expect(after[0]!.content).toContain("A smoothing treatment.");
    expect((await kb(s.tenantId)).some((r) => r.content.includes("zanzibarite"))).toBe(false);
  });

  it("a salon with no services and no open branch still gets its salon and policy facts, and a search answers instead of failing", async () => {
    const o = await register(h);
    const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
    await settled(tenantId);
    await q("UPDATE services SET deleted_at = now() WHERE tenant_id = $1", [tenantId]);
    await q("UPDATE branches SET is_active = false WHERE tenant_id = $1", [tenantId]);
    const r = await sync(o);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "done", documents: 2 });
    expect([...new Set((await kb(tenantId)).map((x) => x.key))].sort()).toEqual(["crm:policies", "crm:salon"]);
    const found = await ks().search(tenantId, "opening hours on Sunday");
    expect(found.status).toBe("ok");
    expect((found as { chunks: Array<{ text: string }> }).chunks.every((c) => !/Opening hours/.test(c.text))).toBe(true);
    // The branch opens again: its hours come back.
    await q("UPDATE branches SET is_active = true WHERE tenant_id = $1", [tenantId]);
    expect((await sync(o)).status).toBe(200);
    expect((await kb(tenantId)).some((x) => x.key.startsWith("crm:branch:"))).toBe(true);
  });

  it("two syncs of one salon at once both finish, and leave each fact once", async () => {
    const s = await salonIn(h);
    await settled(s.tenantId);
    await q("DELETE FROM knowledge_bases WHERE tenant_id = $1", [s.tenantId]);
    const [a, b] = await Promise.all([sync(s), sync(s)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const docs = await q("SELECT source_url, count(*)::int AS n FROM knowledge_documents WHERE tenant_id = $1 GROUP BY source_url", [s.tenantId]);
    expect(docs.length).toBeGreaterThan(0);
    expect(docs.filter((d) => d.n !== 1)).toEqual([]);
    expect((await q("SELECT count(*)::int AS n FROM knowledge_bases WHERE tenant_id = $1 AND deleted_at IS NULL", [s.tenantId]))[0].n).toBe(1);
    // A chunk is embedded once.
    expect((await q("SELECT count(*)::int AS n FROM knowledge_chunks c LEFT JOIN knowledge_embeddings e ON e.chunk_id = c.id WHERE c.tenant_id = $1 AND e.id IS NULL", [s.tenantId]))[0].n).toBe(0);
  });

  it("chunks plain text as the agent did: nothing for blank text, repeated lines once, and a run without sentence ends cut at 1000 with 200 overlap", () => {
    const c = new ChunkingService();
    expect(c.chunk("")).toEqual([]);
    expect(c.chunk(" \n\r\n  ")).toEqual([]);
    expect(c.chunk("Open daily.\nOPEN   DAILY.\nParking behind.").map((x) => x.chunkText)).toEqual(["Open daily.\nParking behind."]);
    const solid = "x".repeat(2500);
    const parts = c.chunk(solid);
    expect(parts.map((x) => x.chunkText.length)).toEqual([1000, 1000, 900]);
    expect(parts.map((x) => x.chunkIndex)).toEqual([0, 1, 2]);
    expect(parts.every((x) => x.tokenCount >= 1)).toBe(true);
  });
});

describe("knowledge base, live mode without an OpenAI key", () => {
  let live: Harness;
  beforeAll(async () => {
    live = await openHarness({ AI_MODE: "live", KNOWLEDGE_SYNC_DELAY_MS: "1000" });
  });
  afterAll(() => live.close());

  it("saving a service still works; a sync says the AI is unavailable and a search says it failed", async () => {
    const s = await salonIn(live);
    expect((await call(live, "POST", "/services", { token: s.token, body: { name: "Threading", durationMin: 15, price: "100" } })).status).toBe(201);
    const r = await call(live, "POST", "/kb/sync-from-crm", { token: s.token });
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe("AI_UNAVAILABLE");
    expect((await live.owner.query("SELECT count(*)::int AS n FROM knowledge_documents WHERE tenant_id = $1", [s.tenantId])).rows[0].n).toBe(0);
    expect(await live.app.get(KnowledgeService).search(s.tenantId, "threading")).toEqual({ status: "none" });
  });
});
