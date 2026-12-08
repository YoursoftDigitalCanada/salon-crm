// Phase 16 (Dev B): global announcements (PLAN.md §2A "global announcements", §5.1 announcements). The platform
// writes them (platform connection, audited with before and after); every signed-in user sees the live ones in the
// dashboard as a banner until they close it (announcement_dismissals, their own rows only: RLS on app.user_id).
// Plain text only: stored as typed, answered as typed, and the dashboard renders it as text, never as HTML.
// Live = started (starts_at ≤ now) and not ended (no ends_at, or ends_at > now); scheduled = starts later; ended.
import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { type Prisma, type PrismaClient, withUser } from "@salon/db";
import type { AdminAnnouncementInput, AdminAnnouncementPatch } from "@salon/shared";
import type { AuthContext } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";
import { AdminAuditService } from "./admin-audit.service";
import { notFound } from "./admin.guard";
import { PlatformDb } from "./platform-db";

export interface AnnouncementView {
  id: string;
  title: string;
  body: string;
  startsAt: string;
  endsAt: string | null;
}

interface Row {
  id: string;
  title: string;
  body: string;
  startsAt: Date;
  endsAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const SELECT = { id: true, title: true, body: true, startsAt: true, endsAt: true, createdAt: true, updatedAt: true } as const;
const view = (r: Row): AnnouncementView => ({ id: r.id, title: r.title, body: r.body, startsAt: r.startsAt.toISOString(), endsAt: r.endsAt?.toISOString() ?? null });
const json = (v: AnnouncementView) => ({ ...v }) as Prisma.InputJsonObject;
export const stateOf = (r: { startsAt: Date; endsAt: Date | null }, now: Date): "scheduled" | "live" | "ended" =>
  r.startsAt > now ? "scheduled" : r.endsAt && r.endsAt <= now ? "ended" : "live";

@Injectable()
export class AnnouncementsService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly platform: PlatformDb,
    private readonly audit: AdminAuditService,
  ) {}

  // ---- the platform (admin routes)

  async list(now = new Date()) {
    const rows = await this.platform.db.announcement.findMany({ orderBy: [{ startsAt: "desc" }, { id: "desc" }], take: 200, select: SELECT });
    const counts = await this.platform.db.announcementDismissal.groupBy({ by: ["announcementId"], where: { announcementId: { in: rows.map((r) => r.id) } }, _count: { _all: true } });
    const dismissed = new Map(counts.map((c) => [c.announcementId, c._count._all]));
    return { data: rows.map((r) => ({ ...view(r), state: stateOf(r, now), dismissals: dismissed.get(r.id) ?? 0, updatedAt: r.updatedAt.toISOString() })) };
  }

  async create(admin: AuthContext, input: AdminAnnouncementInput) {
    return this.platform.db.$transaction(async (tx) => {
      const r = await tx.announcement.create({ data: { title: input.title, body: input.body, startsAt: new Date(input.startsAt), endsAt: input.endsAt ? new Date(input.endsAt) : null }, select: SELECT });
      await this.audit.write({ adminId: admin.userId, action: "admin.announcement.created", entity: "announcement", entityId: r.id, diff: { before: null, after: json(view(r)) } as Prisma.InputJsonObject, ip: admin.ip }, tx);
      return { ...view(r), state: stateOf(r, new Date()) };
    });
  }

  async update(admin: AuthContext, id: string, input: AdminAnnouncementPatch) {
    return this.platform.db.$transaction(async (tx) => {
      const before = await tx.announcement.findUnique({ where: { id }, select: SELECT });
      if (!before) throw notFound();
      const startsAt = input.startsAt !== undefined ? new Date(input.startsAt) : before.startsAt;
      const endsAt = input.endsAt !== undefined ? (input.endsAt ? new Date(input.endsAt) : null) : before.endsAt;
      if (endsAt && endsAt <= startsAt) {
        throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Some fields are invalid", fields: { endsAt: ["Must end after it starts"] } });
      }
      const r = await tx.announcement.update({ where: { id }, data: { title: input.title, body: input.body, startsAt, endsAt }, select: SELECT });
      await this.audit.write({ adminId: admin.userId, action: "admin.announcement.updated", entity: "announcement", entityId: id, diff: { before: json(view(before)), after: json(view(r)) } as Prisma.InputJsonObject, ip: admin.ip }, tx);
      return { ...view(r), state: stateOf(r, new Date()) };
    });
  }

  async remove(admin: AuthContext, id: string) {
    await this.platform.db.$transaction(async (tx) => {
      const before = await tx.announcement.findUnique({ where: { id }, select: SELECT });
      if (!before) throw notFound();
      await tx.announcement.delete({ where: { id } });
      await this.audit.write({ adminId: admin.userId, action: "admin.announcement.deleted", entity: "announcement", entityId: id, diff: { before: json(view(before)), after: null } as Prisma.InputJsonObject, ip: admin.ip }, tx);
    });
  }

  // ---- every signed-in user (the dashboard's banner), as app_user

  /** Live announcements this user hasn't closed, newest first. */
  async forUser(userId: string, now = new Date()): Promise<{ data: AnnouncementView[] }> {
    const rows = await this.prisma.announcement.findMany({
      where: { startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
      orderBy: [{ startsAt: "desc" }, { id: "desc" }],
      take: 20,
      select: SELECT,
    });
    if (!rows.length) return { data: [] };
    const closed = await withUser(this.prisma, userId, (tx) => tx.announcementDismissal.findMany({ where: { userId, announcementId: { in: rows.map((r) => r.id) } }, select: { announcementId: true } }));
    const gone = new Set(closed.map((d) => d.announcementId));
    return { data: rows.filter((r) => !gone.has(r.id)).map(view) };
  }

  /** Close the banner for this user (again: nothing changes). */
  async dismiss(userId: string, id: string): Promise<void> {
    const exists = await this.prisma.announcement.count({ where: { id } });
    if (!exists) throw notFound();
    await withUser(this.prisma, userId, (tx) => tx.announcementDismissal.createMany({ data: [{ announcementId: id, userId }], skipDuplicates: true }));
  }
}
