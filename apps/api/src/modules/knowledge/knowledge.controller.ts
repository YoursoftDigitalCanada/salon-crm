// POST /api/v1/kb/sync-from-crm (PLAN.md §API "AI agent": `/kb/sync-from-crm`): rebuilds the salon's knowledge from
// its CRM now, for whoever manages the salon's settings (owners and managers, as the other settings screens). Answers
// what the sync did (200, `status: "done"`). A sync still running after SYNC_WAIT_MS (20 s) answers 202
// `status: "running"` and finishes by itself (audited then), so a big catalogue or a slow OpenAI never holds the
// request past the proxy's or client's time limit. When the AI can't embed (OpenAI down, live without a key): 503
// AI_UNAVAILABLE, and the previous knowledge stays as it was.
import { Controller, Inject, Logger, Post, Res, ServiceUnavailableException } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { type PrismaClient, withTenant } from "@salon/db";
import { AuditService } from "../../common/audit.service";
import { Auth, type AuthContext, RequirePerm } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";
import { EmbeddingUnavailableError } from "./embeddings";
import { KnowledgeService } from "./knowledge.service";

/** How long the request waits for the sync (under a 30 s request limit); past it, 202 and the sync goes on. */
export const SYNC_WAIT_MS = 20_000;

@RequirePerm("settings.manage")
@Controller("kb")
export class KnowledgeController {
  private readonly log = new Logger("Knowledge");

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly knowledge: KnowledgeService,
    private readonly audit: AuditService,
  ) {}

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
