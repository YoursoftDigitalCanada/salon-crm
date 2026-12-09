// The owner's notes for the AI (Phase 18D): free text with a title ("About us", "Parking", "Policies"), written on the
// Knowledge base page and edited in place. Built as the FAQs are (faq.controller.ts: owners and managers, every change
// audited, removing is a soft delete, a limit per salon under a per-salon lock) and, like them, listed among
// KNOWLEDGE_SOURCES (knowledge-sync.ts), so each save queues the salon's debounced knowledge sync. A note becomes one
// knowledge document ("note:<id>", owner-source.ts), chunked like the CRM's. Removing one also removes its knowledge
// document at once (not at the next sync), so it is never searchable after it is gone.
import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from "@nestjs/common";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import { ZodPipe } from "@salon/server-kit";
import { z } from "zod";
import { AuditService } from "../../common/audit.service";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";

/** Notes one salon may keep (not deleted), and how long each may be. */
export const MAX_NOTES = 30;
export const NOTE_TITLE_MAX = 120;
export const NOTE_BODY_MAX = 4000;

const fields = {
  title: z
    .string()
    .trim()
    .min(2, "Write at least 2 characters")
    .max(NOTE_TITLE_MAX, `At most ${NOTE_TITLE_MAX} characters`),
  body: z
    .string()
    .trim()
    .min(3, "Write at least 3 characters")
    .max(NOTE_BODY_MAX, `At most ${NOTE_BODY_MAX} characters`),
};
export const noteCreateSchema = z.object(fields).strict();
export const noteUpdateSchema = z
  .object(fields)
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");
type NoteCreate = z.infer<typeof noteCreateSchema>;
type NoteUpdate = z.infer<typeof noteUpdateSchema>;

const id = new ParseUUIDPipe();
const select = { id: true, title: true, body: true, createdAt: true, updatedAt: true } as const;
const missing = () => new NotFoundException({ code: "NOT_FOUND", message: "Note not found" });

@RequirePerm("settings.manage")
@Controller("kb/notes")
export class NotesController {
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
    const data = await withTenant(this.prisma, t.tenantId, (tx) =>
      tx.knowledgeNote.findMany({
        where: { tenantId: t.tenantId, deletedAt: null },
        orderBy: { createdAt: "asc" },
        select,
      }),
    );
    return { data, limits: { notes: MAX_NOTES, title: NOTE_TITLE_MAX, body: NOTE_BODY_MAX } };
  }

  @Post()
  @HttpCode(201)
  create(@Auth() a: AuthContext, @Body(new ZodPipe(noteCreateSchema)) body: NoteCreate) {
    return this.change(a, async (tx, t) => {
      // One add at a time per salon, so two at once can't both pass the limit.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${t.tenantId}:kb-notes`}, 0))`;
      const n = await tx.knowledgeNote.count({ where: { tenantId: t.tenantId, deletedAt: null } });
      if (n >= MAX_NOTES)
        throw new ConflictException({
          code: "NOTE_LIMIT",
          message: `A salon can keep up to ${MAX_NOTES} notes. Remove one to add another.`,
          details: { limit: MAX_NOTES },
        });
      const note = await tx.knowledgeNote.create({
        data: { ...body, tenantId: t.tenantId },
        select,
      });
      await this.audit.write(tx, {
        tenantId: t.tenantId,
        userId: t.userId,
        action: "knowledge.note.create",
        entity: "knowledge_note",
        entityId: note.id,
        ip: t.ip,
        diff: { title: note.title },
      });
      return note;
    });
  }

  @Patch(":id")
  update(
    @Auth() a: AuthContext,
    @Param("id", id) nid: string,
    @Body(new ZodPipe(noteUpdateSchema)) body: NoteUpdate,
  ) {
    return this.change(a, async (tx, t) => {
      const before = await tx.knowledgeNote.findFirst({
        where: { tenantId: t.tenantId, id: nid, deletedAt: null },
        select,
      });
      if (!before) throw missing();
      const note = await tx.knowledgeNote.update({ where: { id: before.id }, data: body, select });
      await this.audit.write(tx, {
        tenantId: t.tenantId,
        userId: t.userId,
        action: "knowledge.note.update",
        entity: "knowledge_note",
        entityId: note.id,
        ip: t.ip,
        diff: { changed: Object.keys(body) },
      });
      return note;
    });
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) nid: string) {
    await this.change(a, async (tx, t) => {
      // The knowledge sync's lock: a sync writing now can't put the note's document back after this.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${t.tenantId}::text || 'knowledge', 0))`;
      const note = await tx.knowledgeNote.findFirst({
        where: { tenantId: t.tenantId, id: nid, deletedAt: null },
        select: { id: true, title: true },
      });
      if (!note) throw missing();
      await tx.knowledgeNote.update({ where: { id: note.id }, data: { deletedAt: new Date() } });
      await tx.knowledgeDocument.deleteMany({
        where: { tenantId: t.tenantId, sourceUrl: `note:${note.id}` },
      });
      await this.audit.write(tx, {
        tenantId: t.tenantId,
        userId: t.userId,
        action: "knowledge.note.delete",
        entity: "knowledge_note",
        entityId: note.id,
        ip: t.ip,
        diff: { title: note.title },
      });
    });
  }
}
