// POST /api/v1/kb/sync-from-crm (PLAN.md §API "AI agent": `/kb/sync-from-crm`): rebuilds the salon's knowledge from
// its CRM now, for whoever manages the salon's settings (owners and managers, as the other settings screens). Answers
// what the sync did (200, `status: "done"`). A sync still running after SYNC_WAIT_MS (20 s) answers 202
// `status: "running"` and finishes by itself (audited then), so a big catalogue or a slow OpenAI never holds the
// request past the proxy's or client's time limit. When the AI can't embed (OpenAI down, live without a key): 503
// AI_UNAVAILABLE, and the previous knowledge stays as it was.
//
// GET /api/v1/kb (Phase 13, the Knowledge base page): what the AI knows, document by document with its chunks and
// where each came from (the salon, a branch, a service, the booking policies or an FAQ), when it was last synced and
// how the sync stands: "syncing" (running now), "queued" (a save asked for one, it runs within seconds), "failed" (the
// last one didn't work; the previous knowledge stays), "synced", or "never". After ai-agent-platform's knowledge
// base screens (knowledge-bases/[id]: documents with their status, chunk-viewer.tsx: each chunk's text and tokens).
import { Controller, Get, Inject, Logger, Post, Res, ServiceUnavailableException } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { type PrismaClient, withTenant } from "@salon/db";
import { AuditService } from "../../common/audit.service";
import { Auth, type AuthContext, RequirePerm } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";
import { EmbeddingUnavailableError } from "./embeddings";
import { CRM_KNOWLEDGE_BASE, KnowledgeService } from "./knowledge.service";
import { KnowledgeSyncQueue } from "./knowledge-sync";

/** How long the request waits for the sync (under a 30 s request limit); past it, 202 and the sync goes on. */
export const SYNC_WAIT_MS = 20_000;

/** Where a document came from, by its key (crm-source.ts, owner-source.ts): salon, branch, service, policies, faq, upload, website or note. */
export function sourceOf(key: string | null): string {
  if (!key) return "other";
  if (key.startsWith("faq:")) return "faq";
  if (key.startsWith("upload:")) return "upload";
  if (key.startsWith("web:")) return "website";
  if (key.startsWith("note:")) return "note";
  const kind = key.split(":")[1] ?? "";
  return ["salon", "branch", "service", "policies"].includes(kind) ? kind : "other";
}

@RequirePerm("settings.manage")
@Controller("kb")
export class KnowledgeController {
  private readonly log = new Logger("Knowledge");

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly knowledge: KnowledgeService,
    private readonly audit: AuditService,
    private readonly queue: KnowledgeSyncQueue,
  ) {}

  @Get()
  async overview(@Auth() a: AuthContext) {
    const tenantId = a.tenantId!;
    const kb = await withTenant(this.prisma, tenantId, async (tx) => {
      const base = await tx.knowledgeBase.findFirst({ where: { tenantId, name: CRM_KNOWLEDGE_BASE, deletedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true, name: true, updatedAt: true } });
      if (!base) return null;
      const documents = await tx.knowledgeDocument.findMany({
        where: { tenantId, knowledgeBaseId: base.id, deletedAt: null },
        orderBy: [{ sourceType: "asc" }, { title: "asc" }],
        select: { id: true, title: true, sourceType: true, sourceUrl: true, status: true, updatedAt: true, knowledgeChunks: { orderBy: { ordinal: "asc" }, select: { id: true, ordinal: true, content: true, tokenCount: true } } },
      });
      return { base, documents };
    });
    const [failure, waiting, running] = await Promise.all([this.knowledge.lastFailure(tenantId), this.queue.waiting(tenantId).catch(() => 0), this.knowledge.isRunning(tenantId)]);
    const lastSyncedAt = kb?.base.updatedAt ?? null;
    const failed = failure && (!lastSyncedAt || Date.parse(failure.at) >= lastSyncedAt.getTime());
    const status = running ? "syncing" : waiting > 0 ? "queued" : failed ? "failed" : kb ? "synced" : "never";
    const documents = (kb?.documents ?? []).map(({ sourceUrl, knowledgeChunks, ...d }) => ({ ...d, source: sourceOf(sourceUrl), chunks: knowledgeChunks }));
    return {
      status,
      lastSyncedAt,
      failedAt: failed ? failure.at : null,
      aiUnavailable: failed ? failure.unavailable : false,
      documents,
      counts: { documents: documents.length, chunks: documents.reduce((n, d) => n + d.chunks.length, 0) },
    };
  }

  @Post("sync-from-crm")
  async sync(@Auth() a: AuthContext, @Res({ passthrough: true }) reply: FastifyReply) {
    const tenantId = a.tenantId!;
    const done = this.knowledge.sync(tenantId).then(async (r) => {
      await withTenant(this.prisma, tenantId, (tx) => this.audit.write(tx, { tenantId, userId: a.userId, action: "knowledge.synced", entity: "knowledge_base", entityId: r.knowledgeBaseId, diff: { ...r }, ip: a.ip }), { userId: a.userId });
      return r;
    });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((res) => {
      timer = setTimeout(() => res("late"), SYNC_WAIT_MS);
    });
    try {
      const r = await Promise.race([done, late]);
      if (r === "late") {
        // Still running (a big catalogue, a slow OpenAI): it finishes on its own (and is audited then).
        done.catch((err: unknown) => this.log.warn(`knowledge of ${tenantId} not synced: ${err instanceof Error ? err.message : String(err)}`));
        void reply.status(202);
        return { status: "running" };
      }
      void reply.status(200);
      return { status: "done", ...r };
    } catch (err) {
      if (err instanceof EmbeddingUnavailableError) throw new ServiceUnavailableException({ code: "AI_UNAVAILABLE", message: "The AI can't read the salon's details right now: the knowledge stays as it was. Try again later." });
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
