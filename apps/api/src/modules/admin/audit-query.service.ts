// Phase 16 (Dev B): GET /admin/audit, the audit trail across salons (PLAN.md §6 Admin row "/admin/audit"), newest
// first, a page at a time. Filters: a salon (its rows, and the platform's reads about it), a user (done by them, or
// by a platform admin acting as them, or by them while acting as someone), an action or an action prefix ("admin."),
// a time range.
import { BadRequestException, Injectable } from "@nestjs/common";
import { Prisma } from "@salon/db";
import { type AdminAuditQuery, supportLabel } from "@salon/shared";
import { PlatformDb } from "./platform-db";

const badCursor = () => new BadRequestException({ code: "VALIDATION_ERROR", message: "This page link isn't valid", fields: { cursor: ["This page link isn't valid"] } });
const encodeCursor = (at: Date, id: string) => Buffer.from(`${at.toISOString()}|${id}`).toString("base64url");
function decodeCursor(c: string): { at: Date; id: string } {
  const [iso, id] = Buffer.from(c, "base64url").toString().split("|");
  const at = new Date(iso ?? "");
  if (!id || !/^[0-9a-f-]{36}$/.test(id) || Number.isNaN(at.getTime())) throw badCursor();
  return { at, id };
}

interface Row {
  id: string;
  tenant_id: string | null;
  tenant_name: string | null;
  user_id: string | null;
  user_name: string | null;
  user_email: string | null;
  impersonator_id: string | null;
  impersonator_name: string | null;
  action: string;
  entity: string;
  entity_id: string | null;
  diff: unknown;
  ip: string | null;
  created_at: Date;
}

@Injectable()
export class AuditQueryService {
  constructor(private readonly platform: PlatformDb) {}

  async search(q: AdminAuditQuery) {
    const conds: Prisma.Sql[] = [Prisma.sql`true`];
    if (q.tenantId) conds.push(Prisma.sql`(l.tenant_id = ${q.tenantId}::uuid OR (l.tenant_id IS NULL AND l.entity = 'tenant' AND l.entity_id = ${q.tenantId}))`);
    if (q.userId) conds.push(Prisma.sql`(l.user_id = ${q.userId}::uuid OR l.impersonator_id = ${q.userId}::uuid)`);
    if (q.action) conds.push(q.action.endsWith(".") ? Prisma.sql`starts_with(l.action, ${q.action})` : Prisma.sql`l.action = ${q.action}`);
    if (q.from) conds.push(Prisma.sql`l.created_at >= ${new Date(q.from)}`);
    if (q.to) conds.push(Prisma.sql`l.created_at < ${new Date(q.to)}`);
    if (q.cursor) {
      const c = decodeCursor(q.cursor);
      conds.push(Prisma.sql`(l.created_at, l.id) < (${c.at}, ${c.id}::uuid)`);
    }
    const rows = await this.platform.db.$queryRaw<Row[]>`
      SELECT l.id, l.tenant_id, t.name AS tenant_name, l.user_id, u.name AS user_name, u.email::text AS user_email,
             l.impersonator_id, i.name AS impersonator_name, l.action, l.entity, l.entity_id, l.diff, l.ip, l.created_at
        FROM audit_logs l
        LEFT JOIN tenants t ON t.id = l.tenant_id
        LEFT JOIN users u ON u.id = l.user_id
        LEFT JOIN users i ON i.id = l.impersonator_id
       WHERE ${Prisma.join(conds, " AND ")}
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT ${q.limit + 1}`;
    const more = rows.length > q.limit;
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      data: page.map((r) => ({
        id: r.id,
        at: r.created_at.toISOString(),
        action: r.action,
        entity: r.entity,
        entityId: r.entity_id,
        tenant: r.tenant_id ? { id: r.tenant_id, name: r.tenant_name ?? "" } : null,
        user: r.user_id ? { id: r.user_id, name: r.user_name ?? "", email: r.user_email ?? "" } : null,
        impersonator: r.impersonator_id ? { id: r.impersonator_id, name: r.impersonator_name ?? "" } : null,
        // Who it shows as: "Platform support (as <member>)" when an admin acted as the member.
        actor: r.impersonator_id ? supportLabel(r.user_name ?? "") : (r.user_name ?? null),
        diff: r.diff,
        ip: r.ip,
      })),
      next: more && last ? encodeCursor(last.created_at, last.id) : null,
    };
  }
}
