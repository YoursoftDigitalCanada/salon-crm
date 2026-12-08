// Keeping the knowledge base in step with the CRM (PLAN.md review log #74 step 5). New here (ai-agent-platform queues
// one embedding job per uploaded document or FAQ save: embedding/embedding.queue.ts, faq/faq.service.ts).
//
// When: after any successful change through the screens that hold what the knowledge is made of (services and
// categories: CatalogController; branches, hours, closures, booking settings: SetupController; the salon's name and
// address: BusinessController; who does which service at what price: StaffController; the first-run wizard:
// OnboardingController; a payment account connected or removed, which decides whether deposits are taken:
// PaymentsController), a sync of that salon is queued. A new salon (sign-up, POST /auth/register, or another salon,
// POST /tenants) gets its first sync too: those answer with a session in the new salon, whose id is read from it. It is caught on the way out of the request (an interceptor)
// rather than added to each of those services, so the services stay as they are and a new route on those screens is
// covered without remembering to. The interceptor only queues; the save has already been committed and its answer
// is never held up or changed, whatever happens to the sync.
//
// Debounced: saves of one salon within KNOWLEDGE_SYNC_DELAY_MS (default 5 s) of each other share one job, run at the
// end of that window (BullMQ jobs with one id per salon and window: a second add of the same id is ignored). The sync
// reads the CRM when it runs, so it sees every save of the window; a wizard or a burst of edits embeds once. The queue
// is Redis's, so with several API processes a window still makes one job; the sync itself holds a per-salon lock.
//
// A failed sync (OpenAI down, live without a key) is logged and not retried by itself: the previous knowledge stays
// searchable, and the next save, a search that finds no knowledge, or POST /kb/sync-from-crm tries again. To be
// confirmed: whether a timed retry is wanted.
import { type CallHandler, type ExecutionContext, Inject, Injectable, Logger, type NestInterceptor, type OnModuleDestroy, type OnModuleInit, type Type } from "@nestjs/common";
import type { Observable } from "rxjs";
import { tap } from "rxjs";
import type { AuthedRequest } from "../../common/auth-context";
import type { Env } from "../../env";
import { ENV } from "../../infra/infra.module";
import { openQueue, type OpenQueue } from "../../infra/queues";
import { BusinessController } from "../business/business.controller";
import { CatalogController } from "../catalog/catalog.controller";
import { AuthController } from "../auth/auth.controller";
import { MeController } from "../me/me.controller";
import { OnboardingController } from "../onboarding/onboarding.controller";
import { PaymentsController } from "../payments/payments.controller";
import { SetupController } from "../setup/setup.controller";
import { StaffController } from "../staff/staff.controller";
import { EmbeddingUnavailableError } from "./embeddings";
import { KnowledgeService } from "./knowledge.service";

const QUEUE = "knowledge";

interface Job {
  tenantId: string;
}

/** The screens whose saves change what the knowledge says. */
export const KNOWLEDGE_SOURCES: ReadonlySet<Type> = new Set<Type>([CatalogController, SetupController, BusinessController, StaffController, OnboardingController, PaymentsController]);
/** The routes that make a salon (class, handler name); each answers with a session whose `tenant.id` is the new salon. */
const NEW_SALON: ReadonlyArray<[Type, string]> = [
  [AuthController, "register"],
  [MeController, "createTenant"],
];

@Injectable()
export class KnowledgeSyncQueue implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("KnowledgeSync");
  private q?: OpenQueue<Job>;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly knowledge: KnowledgeService,
  ) {}

  onModuleInit() {
    this.q = openQueue<Job>(this.env, QUEUE, (d) => this.run(d.tenantId), this.log);
    this.knowledge.onEmpty = (tenantId) => void this.kick(tenantId);
  }

  async onModuleDestroy() {
    this.knowledge.onEmpty = null;
    await this.q?.close();
  }

  /** Queues a sync of this salon at the end of the current window. Never throws. */
  async kick(tenantId: string): Promise<void> {
    try {
      // At least 1 s (env.ts), so every kick has a window and its job id.
      const window = Math.max(1000, this.env.KNOWLEDGE_SYNC_DELAY_MS);
      const now = Date.now();
      const end = Math.ceil((now + 1) / window) * window;
      await this.q?.queue.add("knowledge.sync", { tenantId }, { jobId: `kb-${tenantId}-${end}`, delay: end - now });
    } catch (err) {
      this.log.warn(`knowledge.sync not queued: ${String(err)}`);
    }
  }

  /** The salon's syncs waiting to run (for tests and support). */
  async waiting(tenantId: string): Promise<number> {
    const jobs = (await this.q?.queue.getJobs(["delayed", "waiting"])) ?? [];
    return jobs.filter((j) => j.data.tenantId === tenantId).length;
  }

  private async run(tenantId: string) {
    try {
      const r = await this.knowledge.sync(tenantId);
      this.log.log(`knowledge of ${tenantId}: ${r.documents} documents, ${r.chunks} chunks, ${r.embedded} embedded, ${r.removed} removed`);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      if (err instanceof EmbeddingUnavailableError) this.log.warn(`knowledge of ${tenantId} not synced, the previous stays: ${why}`);
      else this.log.error(`knowledge of ${tenantId} not synced: ${why}`);
    }
  }
}

/** Queues a knowledge sync after a successful change on one of KNOWLEDGE_SOURCES (registered for every route). */
@Injectable()
export class KnowledgeSyncInterceptor implements NestInterceptor {
  constructor(private readonly queue: KnowledgeSyncQueue) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== "http") return next.handle();
    if (NEW_SALON.some(([c, h]) => c === ctx.getClass() && h === ctx.getHandler().name)) {
      return next.handle().pipe(
        tap((body) => {
          const tenantId = (body as { tenant?: { id?: unknown } } | null)?.tenant?.id;
          if (typeof tenantId === "string") void this.queue.kick(tenantId);
        }),
      );
    }
    if (!KNOWLEDGE_SOURCES.has(ctx.getClass())) return next.handle();
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next.handle();
    return next.handle().pipe(
      tap(() => {
        const tenantId = req.auth?.tenantId;
        if (tenantId) void this.queue.kick(tenantId);
      }),
    );
  }
}
