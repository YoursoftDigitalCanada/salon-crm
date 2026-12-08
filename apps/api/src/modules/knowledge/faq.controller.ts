// The salon's FAQs (Phase 13, the Knowledge base page; PLAN.md §2O "Knowledge base: auto-filled from services/prices/
// hours/policies, plus … FAQs"). Stored in faq_entries, which the knowledge sync already reads (crm-source.ts: each
// active FAQ is one chunk "Question: …\nAnswer: …") and the AI's search answers word for word (knowledge.service.ts
// `search`). The rules are ai-agent-platform's (components/knowledge-bases/faq-form.tsx: a question of 3 to 500
// characters, an answer of 3 to 10,000, active or not), tightened for calls: a question of at most 300 characters, an
// answer of at most 2000 (the most the AI's search hands back per hit), and at most MAX_FAQS per salon (409 beyond). A save queues a sync of the salon (knowledge-sync.ts lists
// this controller among KNOWLEDGE_SOURCES), so the AI knows within seconds. Removing is a soft delete
// (deleted_at). Owners and managers (settings.manage); every change is audited.
import { Body, ConflictException, Controller, Delete, Get, HttpCode, Inject, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from "@nestjs/common";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import { ZodPipe } from "@salon/server-kit";
import { z } from "zod";
import { AuditService } from "../../common/audit.service";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";

const fields = {
  question: z.string().trim().min(3, "Write at least 3 characters").max(300, "At most 300 characters"),
  answer: z.string().trim().min(3, "Write at least 3 characters").max(2000, "At most 2000 characters"),
  isActive: z.boolean(),
};
export const faqCreateSchema = z.object({ ...fields, isActive: fields.isActive.default(true) });
export const faqUpdateSchema = z
  .object(fields)
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");
type FaqCreate = z.infer<typeof faqCreateSchema>;
type FaqUpdate = z.infer<typeof faqUpdateSchema>;

/** FAQs one salon may keep (not deleted). */
export const MAX_FAQS = 200;
const id = new ParseUUIDPipe();
const select = { id: true, question: true, answer: true, isActive: true, createdAt: true, updatedAt: true } as const;
const missing = () => new NotFoundException({ code: "NOT_FOUND", message: "FAQ not found" });

@RequirePerm("settings.manage")
@Controller("kb/faqs")
export class FaqController {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
  ) {}

  private change<T>(a: AuthContext, fn: (tx: Tx, t: TenantAuth) => Promise<T>) {
    const t = a as TenantAuth;
    return withTenant(this.prisma, t.tenantId, (tx) => fn(tx, t), { userId: t.userId });
  }

  @Get()
  async list(@Auth() a: AuthContext) {
    const t = a as TenantAuth;
    const data = await withTenant(this.prisma, t.tenantId, (tx) => tx.faqEntry.findMany({ where: { tenantId: t.tenantId, deletedAt: null }, orderBy: { createdAt: "asc" }, select }));
    return { data };
  }

  @Post()
  @HttpCode(201)
  create(@Auth() a: AuthContext, @Body(new ZodPipe(faqCreateSchema)) body: FaqCreate) {
    return this.change(a, async (tx, t) => {
      // One add at a time per salon, so two at once can't both pass the limit.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${t.tenantId}:faqs`}, 0))`;
      const n = await tx.faqEntry.count({ where: { tenantId: t.tenantId, deletedAt: null } });
      if (n >= MAX_FAQS) throw new ConflictException({ code: "FAQ_LIMIT", message: `A salon can keep up to ${MAX_FAQS} FAQs. Remove one to add another.`, details: { limit: MAX_FAQS } });
      const faq = await tx.faqEntry.create({ data: { tenantId: t.tenantId, ...body }, select });
      await this.audit.write(tx, { tenantId: t.tenantId, userId: t.userId, action: "faq.create", entity: "faq", entityId: faq.id, ip: t.ip, diff: { question: faq.question } });
      return faq;
    });
  }

  @Patch(":id")
  update(@Auth() a: AuthContext, @Param("id", id) fid: string, @Body(new ZodPipe(faqUpdateSchema)) body: FaqUpdate) {
    return this.change(a, async (tx, t) => {
      const before = await tx.faqEntry.findFirst({ where: { tenantId: t.tenantId, id: fid, deletedAt: null }, select });
      if (!before) throw missing();
      const faq = await tx.faqEntry.update({ where: { id: before.id }, data: body, select });
      await this.audit.write(tx, { tenantId: t.tenantId, userId: t.userId, action: "faq.update", entity: "faq", entityId: faq.id, ip: t.ip, diff: { changed: Object.keys(body) } });
      return faq;
    });
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) fid: string) {
    await this.change(a, async (tx, t) => {
      const faq = await tx.faqEntry.findFirst({ where: { tenantId: t.tenantId, id: fid, deletedAt: null }, select: { id: true, question: true } });
      if (!faq) throw missing();
      await tx.faqEntry.update({ where: { id: faq.id }, data: { deletedAt: new Date() } });
      await this.audit.write(tx, { tenantId: t.tenantId, userId: t.userId, action: "faq.delete", entity: "faq", entityId: faq.id, ip: t.ip, diff: { question: faq.question } });
    });
  }
}
