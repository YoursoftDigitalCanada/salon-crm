import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { Prisma, type PrismaClient, withTenant } from "@salon/db";
import type { TimelineQuery, TimelineType } from "@salon/shared";
import type { TenantAuth } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";
import { ClientsService } from "./clients.service";

interface Row {
  id: string;
  at: Date;
  type: TimelineType;
  data: Record<string, unknown>;
}

const badCursor = () => new BadRequestException({ code: "VALIDATION_ERROR", message: "Not a valid page cursor", fields: { before: ["Not a valid page cursor"] } });
const encode = (r: Row) => Buffer.from(`${r.at.toISOString()}|${r.id}`).toString("base64url");
function decode(s: string): { at: Date; id: string } {
  const [at, id] = Buffer.from(s, "base64url").toString().split("|");
  const d = new Date(at ?? "");
  if (Number.isNaN(d.getTime()) || !/^[0-9a-f-]{36}$/.test(id ?? "")) throw badCursor();
  return { at: d, id: id! };
}

/**
 * The client profile's timeline (PLAN.md §6 "Client profile: … visit history, purchases, … messages, files"): one list,
 * newest first, across every table that records something about the client. Paged by (time, id), so new events never
 * shift a page the user is reading. Appointments sit at their start time (upcoming ones come first).
 */
@Injectable()
export class ClientTimelineService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly clients: ClientsService,
  ) {}

  timeline(a: TenantAuth, clientId: string, q: TimelineQuery) {
    const cursor = q.before ? decode(q.before) : null;
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await this.clients.visible(tx, a, clientId);
        const t = a.tenantId;
        const c = clientId;
        const parts: Record<TimelineType, Prisma.Sql> = {
          created: Prisma.sql`SELECT id, created_at AS at, 'created' AS type, jsonb_build_object('source', source) AS data FROM clients WHERE tenant_id = ${t}::uuid AND id = ${c}::uuid`,
          note: Prisma.sql`SELECT n.id, n.created_at, 'note', jsonb_build_object('kind', n.kind, 'body', left(n.body, 300), 'isPinned', n.is_pinned, 'author', u.name)
            FROM client_notes n LEFT JOIN users u ON u.id = n.author_id WHERE n.tenant_id = ${t}::uuid AND n.client_id = ${c}::uuid AND n.deleted_at IS NULL`,
          file: Prisma.sql`SELECT id, created_at, 'file', jsonb_build_object('kind', kind) FROM client_files WHERE tenant_id = ${t}::uuid AND client_id = ${c}::uuid AND deleted_at IS NULL`,
          appointment: Prisma.sql`SELECT ap.id, ap.starts_at, 'appointment', jsonb_build_object('status', ap.status, 'refCode', ap.ref_code, 'endsAt', ap.ends_at,
              'services', (SELECT coalesce(jsonb_agg(jsonb_build_object('service', s.name, 'staff', st.name) ORDER BY i.starts_at), '[]'::jsonb)
                           FROM appointment_items i JOIN services s ON s.id = i.service_id JOIN staff st ON st.id = i.staff_id WHERE i.appointment_id = ap.id))
            FROM appointments ap WHERE ap.tenant_id = ${t}::uuid AND ap.client_id = ${c}::uuid AND ap.deleted_at IS NULL`,
          sale: Prisma.sql`SELECT id, coalesce(closed_at, created_at), 'sale', jsonb_build_object('status', status, 'total', to_char(total, 'FM999999999990.00'), 'invoiceNo', invoice_no)
            FROM sales WHERE tenant_id = ${t}::uuid AND client_id = ${c}::uuid AND deleted_at IS NULL`,
          review: Prisma.sql`SELECT id, created_at, 'review', jsonb_build_object('rating', rating, 'comment', left(comment, 300))
            FROM reviews WHERE tenant_id = ${t}::uuid AND client_id = ${c}::uuid AND deleted_at IS NULL`,
          // Phase 13: with the post-call summary (voice.post_call), when there is one.
          call: Prisma.sql`SELECT cl.id, coalesce(cl.started_at, cl.created_at), 'call', jsonb_build_object('direction', cl.direction, 'status', cl.status, 'durationS', cl.duration_s,
              'summary', left(cs.summary, 300), 'outcome', cs.outcome, 'nextAction', left(cs.next_action, 300))
            FROM calls cl LEFT JOIN call_summaries cs ON cs.call_id = cl.id AND cs.deleted_at IS NULL
           WHERE cl.tenant_id = ${t}::uuid AND cl.client_id = ${c}::uuid AND cl.deleted_at IS NULL`,
          consent: Prisma.sql`SELECT cs.id, coalesce(cs.signed_at, cs.created_at), 'consent', jsonb_build_object('form', f.name)
            FROM consent_signatures cs JOIN consent_forms f ON f.id = cs.form_id WHERE cs.tenant_id = ${t}::uuid AND cs.client_id = ${c}::uuid`,
          message: Prisma.sql`SELECT id, created_at, 'message', jsonb_build_object('event', event, 'channel', channel, 'status', status)
            FROM notification_log WHERE tenant_id = ${t}::uuid AND client_id = ${c}::uuid`,
        };
        const chosen = (q.types ?? (Object.keys(parts) as TimelineType[])).map((k) => parts[k]);
        const after = cursor ? Prisma.sql`WHERE (e.at, e.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty;
        const rows = await tx.$queryRaw<Row[]>`
          SELECT e.id, e.at, e.type, e.data FROM (${Prisma.join(chosen, " UNION ALL ")}) AS e(id, at, type, data)
          ${after}
          ORDER BY e.at DESC, e.id DESC
          LIMIT ${q.limit + 1}`;
        const page = rows.slice(0, q.limit);
        return { data: page.map((r) => ({ id: r.id, type: r.type, at: r.at, ...r.data })), next: rows.length > q.limit ? encode(page[page.length - 1]!) : null };
      },
      { userId: a.userId },
    );
  }
}
