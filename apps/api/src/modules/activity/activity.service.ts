// The Activity feed (PLAN.md §2K "Activity feed (theme Activity page): everything that happened, filterable", §6
// "GET /activity"; Phase 14), read from the salon's audit trail (audit_logs). Each row becomes one of the theme's
// event types (deal, contact, email, task, system; its seed ACTIVITY) with the theme's icon and tone, a title and a
// short body. Only a few known-safe facts are read out of an audit row's `diff` (a lead's or task's name or title, a
// stage's name): never the diff itself, which can hold anything a change carried. Sign-ins and other account events
// (auth.*, tenant.switched) are not salon activity and are left out. Who may read it is not in PLAN.md §7: owners and
// managers (`settings.manage`), to be confirmed.
import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { Prisma, type PrismaClient, withTenant } from "@salon/db";
import { type ActivityItem, type ActivityQuery, type ActivityType, supportLabel } from "@salon/shared";
import type { TenantAuth } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";

/** The first part of an audit action ("lead" of "lead.stage") → the theme's type. Anything else is "system". */
export const TYPE_PREFIXES: Record<Exclude<ActivityType, "system">, string[]> = {
  deal: ["lead", "lead_stage"],
  contact: ["client", "review", "consent", "waitlist", "walk_in", "loyalty", "wallet"],
  email: ["whatsapp", "template", "campaign", "notification", "inbox", "quick_reply", "team_whatsapp"],
  task: ["task", "appointment", "class", "outbound_call"],
};
/** Account events, not salon activity. Phase 16: `impersonation.request` (one per request a platform admin made while
 * acting as a member) is left out too: the change itself is shown, as "Platform support (as …)". */
const HIDDEN_PREFIXES = ["auth", "impersonation"];
const HIDDEN_ACTIONS = ["tenant.switched"];
const KNOWN = Object.values(TYPE_PREFIXES).flat();

export function typeOf(action: string): ActivityType {
  const p = action.split(".")[0] ?? "";
  for (const [t, prefixes] of Object.entries(TYPE_PREFIXES)) if (prefixes.includes(p)) return t as ActivityType;
  return "system";
}

type Tone = ActivityItem["tone"];
const TYPE_LOOK: Record<ActivityType, { icon: string; tone: Tone }> = {
  deal: { icon: "board", tone: "accent" },
  contact: { icon: "user", tone: "accent" },
  email: { icon: "mail", tone: "blue" },
  task: { icon: "note", tone: "amber" },
  system: { icon: "bolt", tone: "accent" },
};

/** The safe facts read out of a diff. */
interface Facts {
  name: string | null;
  to: string | null;
  kind: string | null;
}
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : null);
export function factsOf(diff: unknown): Facts {
  const d = (diff && typeof diff === "object" && !Array.isArray(diff) ? diff : {}) as Record<string, unknown>;
  return { name: str(d.name) ?? str(d.title) ?? str(d.pageName), to: str(d.to), kind: str(d.kind) };
}

/** A client's current name when the diff has none. */
export const withClientName = (f: Facts, clientName: string | null): Facts => (f.name || !clientName ? f : { ...f, name: clientName.slice(0, 120) });

const words = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const PAST: Record<string, string> = { create: "created", update: "updated", delete: "deleted", remove: "removed", add: "added", set: "set", sync: "synced", connect: "connected", disconnect: "disconnected", import: "imported", export: "exported", cancel: "cancelled", move: "moved" };

/** The title and body for one audit row; known actions get the theme's wording, others a plain one. */
export function describe(action: string, entity: string, f: Facts): Pick<ActivityItem, "title" | "body" | "icon" | "tone"> {
  const type = typeOf(action);
  const look = TYPE_LOOK[type];
  const name = f.name ?? "";
  switch (action) {
    case "lead.create":
      return { title: "Lead created", body: name, icon: "plus", tone: "accent" };
    case "lead.stage":
      if (f.kind === "won") return { title: "Lead won", body: name ? `${name} moved to ${f.to ?? "won"}` : "", icon: "trophy", tone: "green" };
      if (f.kind === "lost") return { title: "Lead lost", body: name ? `${name} moved to ${f.to ?? "lost"}` : "", icon: "close", tone: "red" };
      return { title: "Stage changed", body: name ? `${name} moved to ${f.to ?? ""}`.trim() : "", icon: "arrowUpRight", tone: "amber" };
    case "lead.convert":
      return { title: "Lead converted", body: name ? `${name} is now a client` : "", icon: "userPlus", tone: "green" };
    case "lead.update":
      return { title: "Lead updated", body: name, icon: "edit", tone: "accent" };
    case "lead.delete":
      return { title: "Lead deleted", body: name, icon: "trash", tone: "red" };
    case "task.create":
      return { title: "Task created", body: name, icon: "edit", tone: "accent" };
    case "task.complete":
      return { title: "Task completed", body: name, icon: "check", tone: "green" };
    case "task.reopen":
      return { title: "Task reopened", body: name, icon: "refresh", tone: "amber" };
    case "task.delete":
      return { title: "Task deleted", body: name, icon: "trash", tone: "red" };
    case "client.create":
      return { title: "New client", body: name, icon: "user", tone: "accent" };
    case "appointment.create":
      return { title: "Appointment booked", body: name, icon: "calendar", tone: "amber" };
    case "meta_leads.connect":
      return { title: "Integration connected", body: name ? `Facebook Lead Ads: ${name}` : "Facebook Lead Ads", icon: "plug", tone: "green" };
    case "meta_leads.disconnect":
      return { title: "Integration disconnected", body: name ? `Facebook Lead Ads: ${name}` : "Facebook Lead Ads", icon: "plug", tone: "red" };
  }
  const [head = entity, ...rest] = action.split(".");
  const verb = rest.join(" ");
  const title = cap(`${words(head)} ${PAST[verb] ?? words(verb)}`.trim());
  return { title, body: name, ...look };
}

interface Row {
  id: string;
  action: string;
  entity: string;
  entity_id: string | null;
  diff: unknown;
  user_id: string | null;
  user_name: string | null;
  impersonator_id: string | null;
  client_name: string | null;
  created_at: Date;
}

const badCursor = () => new BadRequestException({ code: "VALIDATION_ERROR", message: "This page link isn't valid", fields: { cursor: ["This page link isn't valid"] } });
const encodeCursor = (at: Date, id: string) => Buffer.from(`${at.toISOString()}|${id}`).toString("base64url");
function decodeCursor(c: string): { at: Date; id: string } {
  const [iso, id] = Buffer.from(c, "base64url").toString().split("|");
  const at = new Date(iso ?? "");
  if (!id || !/^[0-9a-f-]{36}$/.test(id) || Number.isNaN(at.getTime())) throw badCursor();
  return { at, id };
}
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

@Injectable()
export class ActivityService {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  /** GET /activity: newest first, a page at a time (cursor: the last row's time and id). */
  list(a: TenantAuth, f: ActivityQuery) {
    const conds: Prisma.Sql[] = [
      Prisma.sql`l.tenant_id = ${a.tenantId}::uuid`,
      Prisma.sql`split_part(l.action, '.', 1) <> ALL(${HIDDEN_PREFIXES}::text[])`,
      Prisma.sql`l.action <> ALL(${HIDDEN_ACTIONS}::text[])`,
    ];
    if (f.type === "system") conds.push(Prisma.sql`split_part(l.action, '.', 1) <> ALL(${KNOWN}::text[])`);
    else if (f.type) conds.push(Prisma.sql`split_part(l.action, '.', 1) = ANY(${TYPE_PREFIXES[f.type]}::text[])`);
    if (f.from) conds.push(Prisma.sql`l.created_at >= ${new Date(f.from)}`);
    if (f.to) conds.push(Prisma.sql`l.created_at < ${new Date(f.to)}`);
    if (f.q) {
      // Only what the feed shows can be searched: the action and the safe facts.
      const like = `%${escapeLike(f.q)}%`;
      conds.push(Prisma.sql`(l.action ILIKE ${like} OR l.diff->>'name' ILIKE ${like} OR l.diff->>'title' ILIKE ${like} OR l.diff->>'to' ILIKE ${like} OR u.name ILIKE ${like})`);
    }
    if (f.cursor) {
      const c = decodeCursor(f.cursor);
      conds.push(Prisma.sql`(l.created_at, l.id) < (${c.at}, ${c.id}::uuid)`);
    }
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const rows = await tx.$queryRaw<Row[]>`
          SELECT l.id, l.action, l.entity, l.entity_id, l.diff, l.user_id, u.name AS user_name, l.impersonator_id, l.created_at,
                 nullif(trim(coalesce(cl.first_name, '') || ' ' || coalesce(cl.last_name, '')), '') AS client_name
            FROM audit_logs l LEFT JOIN users u ON u.id = l.user_id
            -- A client row's audit diff may carry no name ("New client" with an empty body): the client's current name,
            -- in this salon, a deleted client's too. Old audit rows are not changed (Phase 14 review).
            LEFT JOIN clients cl ON l.entity = 'client' AND cl.tenant_id = l.tenant_id AND cl.id::text = l.entity_id
           WHERE ${Prisma.join(conds, " AND ")}
           ORDER BY l.created_at DESC, l.id DESC
           LIMIT ${f.limit + 1}`;
        const more = rows.length > f.limit;
        const page = rows.slice(0, f.limit);
        const data: ActivityItem[] = page.map((r) => ({
          id: r.id,
          type: typeOf(r.action),
          ...describe(r.action, r.entity, withClientName(factsOf(r.diff), r.client_name)),
          action: r.action,
          entity: r.entity,
          entityId: r.entity_id,
          // Phase 16: done by platform support while acting as this member.
          who: r.user_id ? (r.impersonator_id ? { id: r.user_id, name: supportLabel(r.user_name ?? ""), support: true } : { id: r.user_id, name: r.user_name ?? "" }) : null,
          at: r.created_at.toISOString(),
        }));
        const last = page[page.length - 1];
        return { data, next: more && last ? encodeCursor(last.created_at, last.id) : null };
      },
      { userId: a.userId },
    );
  }
}
