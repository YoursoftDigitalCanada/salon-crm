// The salon's knowledge base, kept in step with its CRM and searched by the AI (PLAN.md review log #74 step 5).
//
// Sync: the CRM's documents (crm-source.ts) are chunked and embedded as ai-agent-platform does it
// (embedding/embedding.service.ts: ChunkingService's chunks, embeddings in batches of 64 (EMBEDDING_BATCH_SIZE), one
// embedding per chunk with the model and dimensions that made it). Changed from the agent, which replaces a
// document's chunks and embeds them all again on every run (repositories/embedding.repository.ts
// `replaceDocumentChunks`): here a sync only embeds a chunk whose text the salon has no vector for yet with the current
// model, keeps chunks that didn't change, removes the documents of deleted services, branches and FAQs, and does it all
// at once: everything is embedded first, then written in one transaction, so a failed embedding (OpenAI down, live mode
// without a key) changes nothing and the previous knowledge stays searchable. Two syncs of one salon never write at
// the same time (a per-salon lock); a salon's rows are only ever read and written inside withTenant (row-level
// security), and every query names the salon as well.
//
// Search: copied from the agent's rag/retrieval.service.ts `search` and repositories/rag.repository.ts
// (`findExactFaq`, `runVectorSearch`): an FAQ whose question is exactly the query (any case) is the answer with score
// 1; otherwise the query is embedded and the nearest chunks by cosine distance (pgvector `<=>`, those scoring at least
// RAG_SIMILARITY_THRESHOLD 0.2, best first; the agent's first step, the 10 × topK nearest through the vector index, is
// replaced by exact distances over the salon's own rows, see `vectorQuery`), at most 3 (the agent's realtime
// search: REALTIME_RAG_TOP_K, capped at 3), all within the time the agent gives a call's search
// (REALTIME_RAG_TIMEOUT_MS, also the database's statement_timeout). Changed: only vectors of the current model are
// compared (a change of model, fake to live, would otherwise compare unlike vectors); there is no agent and no
// knowledge base choice, so every active knowledge base of the salon is searched; statement_timeout is set with
// set_config (the agent's `SET LOCAL statement_timeout = $1` can't take a bound value in Postgres); and the agent's
// in-memory exact and semantic caches are left out (they are never emptied when knowledge changes; to be confirmed if
// a cache is wanted, it must be cleared by a sync).
import { Inject, Injectable, Logger } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { KnowledgeAnswer, KnowledgeMatch } from "@salon/ai-tools";
import type { Redis } from "ioredis";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { ChunkingService, estimateTokenCount } from "./chunking";
import { crmDocuments, type SourceDoc } from "./crm-source";
import { EMBEDDING_DIMENSIONS, embeddingModel, type EmbeddingProvider, embeddingProvider, EmbeddingUnavailableError } from "./embeddings";
import { isOwnerKey, liveOwnerKeys, ownerDocuments } from "./owner-source";

/** The knowledge base a salon's CRM fills (one per salon, made on the first sync). */
export const CRM_KNOWLEDGE_BASE = "Services, hours and policies (from the CRM)";
const EMBEDDING_BATCH_SIZE = 64;
const TOP_K = 3;
const SIMILARITY_THRESHOLD = 0.2;
/** Redis key (+ tenant id) of a salon's last failed sync. */
export const SYNC_FAILED_KEY = "kb:sync-failed:";
/** Syncs of a salon running now, on any API server: a counter that expires (SYNCING_TTL_S) if a server dies mid-sync. */
export const SYNCING_KEY = "kb:syncing:";
const SYNCING_TTL_S = 90;
/** Whatever the AI's search hands back per hit, at most (an FAQ answer or a chunk). */
export const SEARCH_HIT_MAX_CHARS = 2000;

export interface SyncResult {
  knowledgeBaseId: string;
  documents: number;
  chunks: number;
  /** Chunks whose text was embedded on this sync (0 when nothing changed). */
  embedded: number;
  removed: number;
}

interface Planned {
  doc: SourceDoc;
  chunks: { text: string; tokenCount: number }[];
}

const clip = (text: string) => (text.length > SEARCH_HIT_MAX_CHARS ? `${text.slice(0, SEARCH_HIT_MAX_CHARS - 1)}…` : text);

@Injectable()
export class KnowledgeService {
  private readonly log = new Logger("Knowledge");
  private readonly chunking = new ChunkingService();
  private readonly provider: EmbeddingProvider;
  /** Set by KnowledgeSyncQueue: asks for a sync soon (a search found no knowledge yet). */
  onEmpty: ((tenantId: string) => void) | null = null;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) private readonly redis: Redis,
  ) {
    this.provider = embeddingProvider(env, redis);
  }

  /** Is a sync of this salon running now, on any server? (Redis; false when Redis can't be asked.) */
  async isRunning(tenantId: string): Promise<boolean> {
    const n = await this.redis.get(`${SYNCING_KEY}${tenantId}`).catch(() => null);
    return Number(n) > 0;
  }

  /** The salon's last failed sync (when, and why in plain words), or null when the last sync worked. */
  async lastFailure(tenantId: string): Promise<{ at: string; unavailable: boolean } | null> {
    const raw = await this.redis.get(`${SYNC_FAILED_KEY}${tenantId}`).catch(() => null);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as { at: string; unavailable: boolean };
    } catch {
      return null;
    }
  }

  /**
   * Rebuilds the salon's knowledge from its CRM. Throws EmbeddingUnavailableError (nothing changed) when it can't embed.
   * A failure is remembered (Redis, a month) for the Knowledge base page until a sync works again; a sync that works
   * touches the knowledge base's updated_at, which the page shows as the last sync.
   */
  async sync(tenantId: string): Promise<SyncResult> {
    const key = `${SYNCING_KEY}${tenantId}`;
    await this.redis.multi().incr(key).expire(key, SYNCING_TTL_S).exec().catch(() => undefined);
    // Kept alive while this sync runs; a server that dies stops renewing it and it lapses.
    const renew = setInterval(() => void this.redis.expire(key, SYNCING_TTL_S).catch(() => undefined), (SYNCING_TTL_S * 1000) / 3);
    renew.unref?.();
    try {
      const r = await this.syncNow(tenantId);
      await this.redis.del(`${SYNC_FAILED_KEY}${tenantId}`).catch(() => undefined);
      return r;
    } catch (err) {
      const failure = { at: new Date().toISOString(), unavailable: err instanceof EmbeddingUnavailableError };
      await this.redis.set(`${SYNC_FAILED_KEY}${tenantId}`, JSON.stringify(failure), "EX", 30 * 86_400).catch(() => undefined);
      throw err;
    } finally {
      clearInterval(renew);
      const left = await this.redis.decr(key).catch(() => 0);
      if (left <= 0) await this.redis.del(key).catch(() => undefined);
    }
  }

  private async syncNow(tenantId: string): Promise<SyncResult> {
    const model = embeddingModel(this.env);
    // The CRM's documents, then what the owner added (uploaded documents, website pages, notes; Phase 18D).
    const docs = [
      ...(await crmDocuments(this.prisma, this.env, tenantId)),
      ...(await ownerDocuments(this.prisma, tenantId)),
    ];
    const planned: Planned[] = docs.map((doc) => ({
      doc,
      chunks:
        doc.sourceType === "faq"
          ? [{ text: doc.content, tokenCount: estimateTokenCount(doc.content) }]
          : this.chunking.chunk(doc.content).map((c) => ({ text: c.chunkText, tokenCount: c.tokenCount })),
    }));

    // What the salon already has a vector for (with this model); only the rest is embedded.
    const known = await withTenant(this.prisma, tenantId, (tx) => this.vectorsByText(tx, tenantId, model));
    const missing = [...new Set(planned.flatMap((p) => p.chunks.map((c) => c.text)))].filter((t) => !known.has(t));
    const fresh = new Map<string, string>();
    for (let i = 0; i < missing.length; i += EMBEDDING_BATCH_SIZE) {
      const batch = missing.slice(i, i + EMBEDDING_BATCH_SIZE);
      const result = await this.provider.generate({ texts: batch, tenantId });
      batch.forEach((text, j) => {
        const v = result.vectors[j];
        if (!v || v.length !== EMBEDDING_DIMENSIONS || !v.every(Number.isFinite)) throw new EmbeddingUnavailableError(`The embedding for a chunk has ${v?.length ?? 0} dimensions, not ${EMBEDDING_DIMENSIONS}`);
        fresh.set(text, `[${v.join(",")}]`);
      });
    }

    return withTenant(
      this.prisma,
      tenantId,
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${tenantId}::text || 'knowledge', 0))`;
        // An upload, website page or note removed while this sync was embedding stays removed (Phase 18D).
        const live = await liveOwnerKeys(tx, tenantId);
        const plan = planned.filter((p) => !isOwnerKey(p.doc.key) || live.has(p.doc.key));
        let kb = await tx.knowledgeBase.findFirst({ where: { tenantId, name: CRM_KNOWLEDGE_BASE, deletedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true } });
        kb ??= await tx.knowledgeBase.create({ data: { tenantId, name: CRM_KNOWLEDGE_BASE }, select: { id: true } });
        const existing = await tx.knowledgeDocument.findMany({
          where: { tenantId, knowledgeBaseId: kb.id },
          orderBy: { createdAt: "asc" },
          select: { id: true, sourceUrl: true, sourceType: true, title: true, content: true, status: true, deletedAt: true, knowledgeChunks: { select: { id: true, ordinal: true, content: true, embedding: { select: { model: true } } } } },
        });
        const byKey = new Map<string, (typeof existing)[number]>();
        const stale: string[] = [];
        for (const d of existing) {
          if (!d.sourceUrl || byKey.has(d.sourceUrl) || !plan.some((p) => p.doc.key === d.sourceUrl)) stale.push(d.id);
          else byKey.set(d.sourceUrl, d);
        }
        const vector = async (text: string) => {
          const v = fresh.get(text) ?? known.get(text) ?? (await this.vectorsByText(tx, tenantId, model, text)).get(text);
          if (!v) throw new Error("Knowledge changed during the sync: try again");
          return v;
        };

        let embedded = 0;
        let chunks = 0;
        for (const p of plan) {
          let d = byKey.get(p.doc.key);
          const fields = { title: p.doc.title.slice(0, 500), sourceType: p.doc.sourceType, content: p.doc.content, status: "completed" as const, deletedAt: null };
          if (!d) {
            const made = await tx.knowledgeDocument.create({ data: { tenantId, knowledgeBaseId: kb.id, sourceUrl: p.doc.key, ...fields }, select: { id: true } });
            d = { ...made, sourceUrl: p.doc.key, ...fields, knowledgeChunks: [] };
          } else if (d.title !== fields.title || d.sourceType !== fields.sourceType || d.content !== fields.content || d.status !== "completed" || d.deletedAt) {
            await tx.knowledgeDocument.update({ where: { id: d.id }, data: fields });
          }
          const keep = new Set<string>();
          for (const [ordinal, c] of p.chunks.entries()) {
            chunks++;
            const same = d.knowledgeChunks.find((x) => x.ordinal === ordinal && !keep.has(x.id) && x.content === c.text && x.embedding?.model === model);
            if (same) {
              keep.add(same.id);
              continue;
            }
            const v = await vector(c.text);
            if (fresh.has(c.text)) embedded++;
            const row = await tx.knowledgeChunk.create({ data: { tenantId, documentId: d.id, ordinal, content: c.text, tokenCount: c.tokenCount }, select: { id: true } });
            keep.add(row.id);
            await tx.$executeRaw`
              INSERT INTO knowledge_embeddings (tenant_id, chunk_id, model, dimensions, embedding)
              VALUES (${tenantId}::uuid, ${row.id}::uuid, ${model}, ${EMBEDDING_DIMENSIONS}, ${v}::vector)`;
          }
          const drop = d.knowledgeChunks.filter((x) => !keep.has(x.id)).map((x) => x.id);
          if (drop.length) await tx.knowledgeChunk.deleteMany({ where: { tenantId, id: { in: drop } } });
        }
        // Deleted services, branches and FAQs (and any duplicate) go, with their chunks and embeddings (ON DELETE CASCADE).
        if (stale.length) await tx.knowledgeDocument.deleteMany({ where: { tenantId, id: { in: stale } } });
        // The last sync, for the Knowledge base page (updated_at moves even when nothing else changed).
        await tx.knowledgeBase.update({ where: { id: kb.id }, data: { updatedAt: new Date() } });
        return { knowledgeBaseId: kb.id, documents: plan.length, chunks, embedded, removed: stale.length };
      },
      { timeout: 60_000 },
    );
  }

  /** The salon's vectors with this model, by chunk text (as pgvector's text form, to be written again as it is). */
  private async vectorsByText(tx: Tx, tenantId: string, model: string, only?: string) {
    const rows = await tx.$queryRaw<{ content: string; v: string }[]>`
      SELECT DISTINCT ON (c.content) c.content, e.embedding::text AS v
        FROM knowledge_embeddings e JOIN knowledge_chunks c ON c.id = e.chunk_id
       WHERE e.tenant_id = ${tenantId}::uuid AND c.tenant_id = ${tenantId}::uuid AND e.model = ${model}
         AND (${only ?? null}::text IS NULL OR c.content = ${only ?? null}::text)`;
    return new Map(rows.map((r) => [r.content, r.v]));
  }

  /**
   * The nearest chunks of this salon to a query vector, best first. Exact distances over the salon's own vectors, never
   * the HNSW index: that index spans every salon, and an `ORDER BY embedding <=> v LIMIT n` through it takes about
   * ef_search (40) nearest vectors of ALL salons first and only then drops other salons' rows, so with many salons
   * holding near-identical text (opening hours, policies) a salon could get none of its own. A salon has few chunks,
   * so the CTE first selects its rows (by tenant_id and model, on the (tenant_id, model) index) with their distance;
   * MATERIALIZED keeps the planner from pushing the outer ORDER BY … LIMIT into it (where it would use HNSW again).
   */
  vectorQuery(tenantId: string, model: string, vector: string): Prisma.Sql {
    return Prisma.sql`
      WITH own AS MATERIALIZED (
        SELECT e.chunk_id, e.embedding <=> ${vector}::vector AS distance
          FROM knowledge_embeddings e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.model = ${model}
      )
      SELECT c.id::text AS "chunkId", d.id::text AS "sourceId", d.source_type AS "sourceType", d.title AS "sourceName",
             d.knowledge_base_id::text AS "knowledgeBaseId", 1 - own.distance AS "relevanceScore", c.content AS "text"
        FROM own
        JOIN knowledge_chunks c ON c.id = own.chunk_id
        JOIN knowledge_documents d ON d.id = c.document_id AND d.deleted_at IS NULL AND d.status = 'completed'
        JOIN knowledge_bases kb ON kb.id = d.knowledge_base_id AND kb.deleted_at IS NULL AND kb.status = 'active'
       WHERE c.tenant_id = ${tenantId}::uuid AND d.tenant_id = ${tenantId}::uuid
         AND 1 - own.distance >= ${SIMILARITY_THRESHOLD}
       ORDER BY own.distance, c.id
       LIMIT ${TOP_K}`;
  }

  /**
   * Searches the salon's knowledge for a call or chat. `none`: the salon has no knowledge searchable with the current
   * model yet (a sync is asked for); `failed`: embedding or the database failed or took longer than
   * REALTIME_RAG_TIMEOUT_MS. Never throws. To keep within the time limit, the query is embedded while the database is
   * asked (one transaction: is there knowledge, is it an FAQ word for word, then the nearest chunks), and the
   * transaction waits for a connection no longer than the limit itself.
   */
  async search(tenantId: string, query: string): Promise<KnowledgeAnswer> {
    const timeoutMs = this.env.REALTIME_RAG_TIMEOUT_MS;
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), timeoutMs);
    timeout.unref?.();
    const model = embeddingModel(this.env);
    // Started now, awaited only if the vectors are needed; a failure is kept, not thrown unhandled.
    const embedding = this.provider.generate({ texts: [query], tenantId, signal: abort.signal }).then(
      (r) => ({ ok: true as const, v: r.vectors[0] ?? [] }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    try {
      const normalized = query.trim().replace(/\s+/g, " ");
      const r = await withTenant(
        this.prisma,
        tenantId,
        async (tx): Promise<KnowledgeAnswer | "empty"> => {
          await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true)`;
          const [head] = await tx.$queryRaw<{ kb: string | null; n: number }[]>`
            SELECT (SELECT id::text FROM knowledge_bases WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NULL AND status = 'active' ORDER BY created_at LIMIT 1) AS kb,
                   (SELECT count(*)::int FROM knowledge_embeddings e
                      JOIN knowledge_chunks c ON c.id = e.chunk_id
                      JOIN knowledge_documents d ON d.id = c.document_id AND d.deleted_at IS NULL AND d.status = 'completed'
                      JOIN knowledge_bases kb ON kb.id = d.knowledge_base_id AND kb.deleted_at IS NULL AND kb.status = 'active'
                     WHERE e.tenant_id = ${tenantId}::uuid AND e.model = ${model}) AS n`;
          const faq = await tx.faqEntry.findFirst({ where: { tenantId, isActive: true, deletedAt: null, question: { equals: normalized, mode: "insensitive" } }, select: { id: true, question: true, answer: true } });
          if (faq) {
            // The agent's exact FAQ answer (retrieval.service.ts): the FAQ itself, score 1.
            return { status: "ok", chunks: [{ chunkId: faq.id, sourceId: faq.id, sourceType: "faq", sourceName: faq.question, knowledgeBaseId: head?.kb ?? "", relevanceScore: 1, text: clip(faq.answer) }] };
          }
          if (!head?.n) return "empty";
          const e = await embedding;
          if (!e.ok) throw e.error;
          abort.signal.throwIfAborted();
          if (e.v.length !== EMBEDDING_DIMENSIONS) return { status: "ok", chunks: [] };
          const rows = await tx.$queryRaw<Array<Omit<KnowledgeMatch, "relevanceScore"> & { relevanceScore: number | string }>>(this.vectorQuery(tenantId, model, `[${e.v.join(",")}]`));
          return { status: "ok", chunks: rows.map((x) => ({ ...x, relevanceScore: Number(x.relevanceScore), text: clip(x.text) })) };
        },
        { timeout: timeoutMs + 250, maxWait: timeoutMs },
      );
      abort.signal.throwIfAborted();
      if (r === "empty") {
        this.onEmpty?.(tenantId);
        return { status: "none" };
      }
      return r;
    } catch (error) {
      this.log.warn(
        abort.signal.aborted
          ? `Knowledge search for ${tenantId} timed out after ${timeoutMs}ms.`
          : `Knowledge search for ${tenantId} failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
      return { status: "failed" };
    } finally {
      clearTimeout(timeout);
      abort.abort();
    }
  }
}
