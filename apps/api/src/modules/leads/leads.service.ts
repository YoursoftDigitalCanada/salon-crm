// Leads (PLAN.md §2F "Leads pipeline (theme Deals page)": enquiries from the booking page, WhatsApp, Instagram,
// walk-in and phone; kanban + list; stages New → Contacted → Interested → Booked → Won/Lost; value, owner, convert to
// client. §5.5 lead_stages / leads, §6 "CRUD /leads, PATCH /leads/:id/stage, POST /leads/:id/convert, CRUD
// /lead-stages"; Phase 14). There is no leads permission yet (to be confirmed): reading needs `clients.view`, changing
// `clients.edit` (the controller), and the pipeline's stages are the salon's settings (`settings.manage`).
//
// A lead's phone is kept as typed and as E.164 with the salon's country (lead-normalization.ts, from the agent).
// Converting finds or makes the client (contact-resolver.ts, from the agent) and links it; converting again gives the
// same client. Nothing is booked. A new owner (not the person assigning) gets an in-app notice (lead_assigned).
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { LeadCreate, LeadListQuery, LeadStageCreate, LeadStageKind, LeadStageMove, LeadStageUpdate, LeadStageView, LeadUpdate, LeadView } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { resolveClient } from "./contact-resolver";
import { normalizeLeadEmail, normalizeLeadPhone, tryLeadPhone } from "./lead-normalization";
import { USER_NOTIFIER, type UserNotifier } from "./notifier";

const notFound = (what = "Lead", field?: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found`, ...(field ? { fields: { [field]: [`${what} not found`] } } : {}) });
const invalid = (message: string, field: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });

const leadInclude = {
  stage: { select: { id: true, name: true, kind: true, deletedAt: true } },
  ownerUser: { select: { id: true, name: true } },
  client: { select: { id: true, firstName: true, lastName: true, deletedAt: true } },
} satisfies Prisma.LeadInclude;
type LeadRow = Prisma.LeadGetPayload<{ include: typeof leadInclude }>;

export function presentLead(l: LeadRow): LeadView {
  const stage = l.stage && !l.stage.deletedAt ? { id: l.stage.id, name: l.stage.name, kind: l.stage.kind as LeadStageKind } : null;
  const client = l.client && !l.client.deletedAt ? l.client : null;
  return {
    id: l.id,
    name: l.name,
    phone: l.phone,
    phoneE164: l.phoneE164,
    email: l.email,
    source: l.source,
    stageId: stage?.id ?? null,
    stage,
    value: l.value.toFixed(2),
    ownerUserId: l.ownerUserId,
    ownerName: l.ownerUser?.name ?? null,
    clientId: client?.id ?? null,
    clientName: client ? [client.firstName, client.lastName].filter(Boolean).join(" ") : null,
    serviceInterest: l.serviceInterest,
    notes: l.notes,
    lostReason: l.lostReason,
    lastContactedAt: l.lastContactedAt?.toISOString() ?? null,
    meta: l.metaLeadgenId ? { leadgenId: l.metaLeadgenId, formId: l.metaFormId, pageId: l.metaPageId } : null,
    createdAt: l.createdAt.toISOString(),
    updatedAt: l.updatedAt.toISOString(),
  };
}

/** An opaque page cursor: the offset into the sorted list. */
export const encodeCursor = (offset: number) => Buffer.from(`o:${offset}`).toString("base64url");
export function decodeCursor(c: string | undefined): number {
  if (!c) return 0;
  const m = /^o:(\d{1,7})$/.exec(Buffer.from(c, "base64url").toString());
  if (!m) throw invalid("This page link isn't valid", "cursor");
  return Number(m[1]);
}

/** An active member of this salon, or a 404 on `field`. */
export async function assertActiveMember(tx: Tx, tenantId: string, userId: string, field: string) {
  const m = await tx.membership.findFirst({ where: { tenantId, userId, status: "active" }, select: { id: true } });
  if (!m) throw notFound("Team member", field);
}

@Injectable()
export class LeadsService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    @Inject(USER_NOTIFIER) private readonly notifier: UserNotifier,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  private changed(tenantId: string, id?: string) {
    this.realtime.toTenant(tenantId, "leads.changed", id ? { id } : {});
    this.realtime.toTenant(tenantId, "activity.changed", {});
  }

  private async country(tx: Tx, tenantId: string) {
    return (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { country: true } })).country;
  }

  private async lead(tx: Tx, tenantId: string, id: string, lock = false) {
    if (lock) await tx.$queryRaw`SELECT id FROM leads WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    const l = await tx.lead.findFirst({ where: { tenantId, id, deletedAt: null }, include: leadInclude });
    if (!l) throw notFound();
    return l;
  }

  private async stage(tx: Tx, tenantId: string, id: string, field = "stageId") {
    const s = await tx.leadStage.findFirst({ where: { tenantId, id, deletedAt: null } });
    if (!s) throw notFound("Stage", field);
    return s;
  }

  private async firstOpenStage(tx: Tx, tenantId: string) {
    return tx.leadStage.findFirst({ where: { tenantId, deletedAt: null, kind: "open" }, orderBy: [{ sort: "asc" }, { createdAt: "asc" }] });
  }

  private async assigned(tx: Tx, a: TenantAuth, leadId: string, name: string, ownerUserId: string | null | undefined, before: string | null) {
    if (!ownerUserId || ownerUserId === before || ownerUserId === a.userId) return;
    await this.notifier.notify(tx, { tenantId: a.tenantId, userIds: [ownerUserId], type: "lead_assigned", title: `Lead assigned to you: ${name}`, link: `/deals/${leadId}` });
  }

  /* ---------------- leads ---------------- */

  /** GET /leads: filters, sort, a page at a time (cursor). */
  list(a: TenantAuth, f: LeadListQuery) {
    return this.tx(a, async (tx) => {
      const and: Prisma.LeadWhereInput[] = [{ tenantId: a.tenantId, deletedAt: null }];
      const q = f.q?.trim();
      if (q) {
        const digits = q.replace(/\D/g, "");
        and.push({
          OR: [
            { name: { contains: q, mode: "insensitive" } },
            { email: { contains: q, mode: "insensitive" } },
            { serviceInterest: { contains: q, mode: "insensitive" } },
            ...(digits.length >= 3 ? [{ phoneE164: { contains: digits } }, { phone: { contains: q } }] : []),
          ],
        });
      }
      if (f.stageId) and.push({ stageId: f.stageId });
      if (f.owner === "me") and.push({ ownerUserId: a.userId });
      else if (f.owner === "none") and.push({ ownerUserId: null });
      else if (f.owner) and.push({ ownerUserId: f.owner });
      if (f.source) and.push({ source: f.source });
      if (f.status === "open") and.push({ OR: [{ stageId: null }, { stage: { kind: "open" } }] });
      else if (f.status) and.push({ stage: { kind: f.status } });
      const orderBy: Prisma.LeadOrderByWithRelationInput[] =
        f.sort === "value_desc" ? [{ value: "desc" }, { id: "asc" }] : f.sort === "value_asc" ? [{ value: "asc" }, { id: "asc" }] : f.sort === "name" ? [{ name: "asc" }, { id: "asc" }] : [{ updatedAt: "desc" }, { id: "desc" }];
      const skip = decodeCursor(f.cursor);
      const where = { AND: and };
      const [rows, total, sums] = await Promise.all([
        tx.lead.findMany({ where, include: leadInclude, orderBy, skip, take: f.limit + 1 }),
        tx.lead.count({ where }),
        tx.lead.aggregate({ where, _sum: { value: true } }),
      ]);
      const more = rows.length > f.limit;
      return {
        data: rows.slice(0, f.limit).map(presentLead),
        total,
        totalValue: (sums._sum.value ?? new Prisma.Decimal(0)).toFixed(2),
        next: more ? encodeCursor(skip + f.limit) : null,
      };
    });
  }

  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => presentLead(await this.lead(tx, a.tenantId, id)));
  }

  async create(a: TenantAuth, d: LeadCreate) {
    const out = await this.tx(a, async (tx) => {
      const phoneE164 = normalizeLeadPhone(d.phone, await this.country(tx, a.tenantId));
      const stage = d.stageId ? await this.stage(tx, a.tenantId, d.stageId) : await this.firstOpenStage(tx, a.tenantId);
      if (d.ownerUserId) await assertActiveMember(tx, a.tenantId, d.ownerUserId, "ownerUserId");
      const l = await tx.lead.create({
        data: {
          tenantId: a.tenantId,
          name: d.name,
          phone: d.phone ?? null,
          phoneE164,
          email: normalizeLeadEmail(d.email),
          source: d.source,
          stageId: stage?.id ?? null,
          value: new Prisma.Decimal(d.value),
          ownerUserId: d.ownerUserId ?? null,
          serviceInterest: d.serviceInterest ?? null,
          notes: d.notes ?? null,
        },
        include: leadInclude,
      });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "lead.create", entity: "lead", entityId: l.id, ip: a.ip, diff: { name: l.name, source: l.source, stage: stage?.name ?? null, value: l.value.toFixed(2) } });
      await this.assigned(tx, a, l.id, l.name, l.ownerUserId, null);
      return presentLead(l);
    });
    this.changed(a.tenantId, out.id);
    return out;
  }

  async update(a: TenantAuth, id: string, d: LeadUpdate) {
    const out = await this.tx(a, async (tx) => {
      const before = await this.lead(tx, a.tenantId, id, true);
      if (d.ownerUserId) await assertActiveMember(tx, a.tenantId, d.ownerUserId, "ownerUserId");
      const phoneE164 = d.phone !== undefined ? normalizeLeadPhone(d.phone, await this.country(tx, a.tenantId)) : undefined;
      const l = await tx.lead.update({
        where: { id: before.id },
        data: {
          ...(d.name !== undefined ? { name: d.name } : {}),
          ...(d.phone !== undefined ? { phone: d.phone, phoneE164 } : {}),
          ...(d.email !== undefined ? { email: normalizeLeadEmail(d.email) } : {}),
          ...(d.source !== undefined ? { source: d.source } : {}),
          ...(d.value !== undefined ? { value: new Prisma.Decimal(d.value) } : {}),
          ...(d.ownerUserId !== undefined ? { ownerUserId: d.ownerUserId } : {}),
          ...(d.serviceInterest !== undefined ? { serviceInterest: d.serviceInterest } : {}),
          ...(d.notes !== undefined ? { notes: d.notes } : {}),
          ...(d.lostReason !== undefined ? { lostReason: d.lostReason } : {}),
          ...(d.lastContactedAt !== undefined ? { lastContactedAt: d.lastContactedAt ? new Date(d.lastContactedAt) : null } : {}),
        },
        include: leadInclude,
      });
      // Which fields changed, never their values (notes may hold anything).
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "lead.update", entity: "lead", entityId: l.id, ip: a.ip, diff: { name: l.name, fields: Object.keys(d).filter((k) => (d as Record<string, unknown>)[k] !== undefined) } });
      await this.assigned(tx, a, l.id, l.name, d.ownerUserId, before.ownerUserId);
      return presentLead(l);
    });
    this.changed(a.tenantId, id);
    return out;
  }

  /** PATCH /leads/:id/stage */
  async moveStage(a: TenantAuth, id: string, d: LeadStageMove) {
    const out = await this.tx(a, async (tx) => {
      const before = await this.lead(tx, a.tenantId, id, true);
      const stage = await this.stage(tx, a.tenantId, d.stageId);
      if (before.stageId === stage.id && d.lostReason === undefined) return presentLead(before);
      const l = await tx.lead.update({
        where: { id: before.id },
        data: { stageId: stage.id, ...(stage.kind === "lost" ? (d.lostReason !== undefined ? { lostReason: d.lostReason } : {}) : { lostReason: null }) },
        include: leadInclude,
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "lead.stage",
        entity: "lead",
        entityId: l.id,
        ip: a.ip,
        diff: { name: l.name, from: before.stage?.name ?? null, to: stage.name, kind: stage.kind, value: l.value.toFixed(2) },
      });
      return presentLead(l);
    });
    this.changed(a.tenantId, id);
    return out;
  }

  /**
   * POST /leads/:id/convert: the lead's client, found (phone, then email; never a deleted one) or made, and linked.
   * Converting again returns the same client; the lead row is locked so two converts of one lead give one client.
   */
  async convert(a: TenantAuth, id: string) {
    const out = await this.tx(a, async (tx) => {
      const l = await this.lead(tx, a.tenantId, id, true);
      if (l.client && !l.client.deletedAt) return { lead: presentLead(l), clientId: l.client.id, created: false };
      // A lead saved before phone_e164 was filled from the salon's country (the migration only copied phones already
      // in E.164, e.g. "416-555-0100" was missed): read it now with the salon's country and keep it (Phase 14 review).
      if (!l.phoneE164 && l.phone) {
        const e164 = tryLeadPhone(l.phone, await this.country(tx, a.tenantId));
        if (e164) {
          await tx.lead.updateMany({ where: { tenantId: a.tenantId, id: l.id, phoneE164: null }, data: { phoneE164: e164 } });
          l.phoneE164 = e164;
        }
      }
      if (!l.phoneE164 && !l.email) throw new BadRequestException({ code: "LEAD_NO_CONTACT", message: "Add a phone number or email to this lead first" });
      const c = await resolveClient(tx, { tenantId: a.tenantId, name: l.name, phoneE164: l.phoneE164, email: l.email, notes: l.serviceInterest ? `Interested in: ${l.serviceInterest}` : null });
      const next = await tx.lead.update({ where: { id: l.id }, data: { clientId: c.id }, include: leadInclude });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "lead.convert", entity: "lead", entityId: l.id, ip: a.ip, diff: { name: l.name, clientId: c.id, created: c.created } });
      return { lead: presentLead(next), clientId: c.id, created: c.created };
    });
    this.changed(a.tenantId, id);
    if (out.created) this.realtime.toTenant(a.tenantId, "clients.changed", { id: out.clientId });
    return out;
  }

  async remove(a: TenantAuth, id: string) {
    await this.tx(a, async (tx) => {
      const l = await this.lead(tx, a.tenantId, id, true);
      await tx.lead.update({ where: { id: l.id }, data: { deletedAt: new Date() } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "lead.delete", entity: "lead", entityId: l.id, ip: a.ip, diff: { name: l.name } });
    });
    this.changed(a.tenantId, id);
  }

  /* ---------------- stages ---------------- */

  /** GET /lead-stages: in order, with how many leads each holds. */
  stages(a: TenantAuth): Promise<{ data: LeadStageView[] }> {
    return this.tx(a, async (tx) => {
      const [rows, counts] = await Promise.all([
        tx.leadStage.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, orderBy: [{ sort: "asc" }, { createdAt: "asc" }] }),
        tx.lead.groupBy({ by: ["stageId"], where: { tenantId: a.tenantId, deletedAt: null }, _count: { _all: true } }),
      ]);
      const n = new Map(counts.map((c) => [c.stageId, c._count._all]));
      return { data: rows.map((s) => ({ id: s.id, name: s.name, kind: s.kind as LeadStageKind, sort: s.sort, count: n.get(s.id) ?? 0 })) };
    });
  }

  private async nameFree(tx: Tx, tenantId: string, name: string, except?: string) {
    const same = await tx.leadStage.findFirst({ where: { tenantId, deletedAt: null, name: { equals: name, mode: "insensitive" }, ...(except ? { id: { not: except } } : {}) }, select: { id: true } });
    if (same) throw new ConflictException({ code: "STAGE_NAME_TAKEN", message: "Another stage has this name", fields: { name: ["Another stage has this name"] } });
  }

  /** Puts `id` at `sort` and renumbers the others 0..n in their order. */
  private async place(tx: Tx, tenantId: string, id: string, sort: number) {
    const rows = await tx.leadStage.findMany({ where: { tenantId, deletedAt: null, id: { not: id } }, orderBy: [{ sort: "asc" }, { createdAt: "asc" }], select: { id: true } });
    const ids = rows.map((r) => r.id);
    ids.splice(Math.min(sort, ids.length), 0, id);
    for (const [i, sid] of ids.entries()) await tx.leadStage.update({ where: { id: sid }, data: { sort: i } });
  }

  async createStage(a: TenantAuth, d: LeadStageCreate) {
    await this.tx(a, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:lead-stages`}, 0))`;
      await this.nameFree(tx, a.tenantId, d.name);
      const count = await tx.leadStage.count({ where: { tenantId: a.tenantId, deletedAt: null } });
      if (count >= 20) throw invalid("At most 20 stages", "name");
      const s = await tx.leadStage.create({ data: { tenantId: a.tenantId, name: d.name, kind: d.kind, sort: count } });
      // By default a new open stage goes after the last open one (before Booked / Lost).
      const openCount = await tx.leadStage.count({ where: { tenantId: a.tenantId, deletedAt: null, kind: "open", id: { not: s.id } } });
      await this.place(tx, a.tenantId, s.id, d.sort ?? (d.kind === "open" ? openCount : count));
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "lead_stage.create", entity: "lead_stage", entityId: s.id, ip: a.ip, diff: { name: d.name, kind: d.kind } });
    });
    this.changed(a.tenantId);
    return this.stages(a);
  }

  async updateStage(a: TenantAuth, id: string, d: LeadStageUpdate) {
    await this.tx(a, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:lead-stages`}, 0))`;
      const s = await this.stage(tx, a.tenantId, id, "id");
      if (d.name !== undefined) await this.nameFree(tx, a.tenantId, d.name, id);
      if (d.kind && d.kind !== "open" && s.kind === "open") {
        const others = await tx.leadStage.count({ where: { tenantId: a.tenantId, deletedAt: null, kind: "open", id: { not: id } } });
        if (!others) throw invalid("Keep at least one open stage", "kind");
      }
      await tx.leadStage.update({ where: { id }, data: { ...(d.name !== undefined ? { name: d.name } : {}), ...(d.kind !== undefined ? { kind: d.kind } : {}) } });
      if (d.sort !== undefined) await this.place(tx, a.tenantId, id, d.sort);
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "lead_stage.update", entity: "lead_stage", entityId: id, ip: a.ip, diff: { name: d.name ?? s.name, ...(d.kind ? { kind: d.kind } : {}), ...(d.sort !== undefined ? { sort: d.sort } : {}) } });
    });
    this.changed(a.tenantId);
    return this.stages(a);
  }

  /** DELETE /lead-stages/:id?moveTo=: its leads move to `moveTo` (default: the first other open stage). */
  async removeStage(a: TenantAuth, id: string, moveTo?: string) {
    await this.tx(a, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:lead-stages`}, 0))`;
      const s = await this.stage(tx, a.tenantId, id, "id");
      if (s.kind === "open" && !(await tx.leadStage.count({ where: { tenantId: a.tenantId, deletedAt: null, kind: "open", id: { not: id } } })))
        throw invalid("Keep at least one open stage", "id");
      if (moveTo === id) throw invalid("Pick another stage", "moveTo");
      const target = moveTo
        ? await this.stage(tx, a.tenantId, moveTo, "moveTo")
        : await tx.leadStage.findFirst({ where: { tenantId: a.tenantId, deletedAt: null, kind: "open", id: { not: id } }, orderBy: [{ sort: "asc" }, { createdAt: "asc" }] });
      const moved = await tx.lead.updateMany({ where: { tenantId: a.tenantId, stageId: id, deletedAt: null }, data: { stageId: target?.id ?? null } });
      await tx.leadStage.update({ where: { id }, data: { deletedAt: new Date() } });
      const rest = await tx.leadStage.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, orderBy: [{ sort: "asc" }, { createdAt: "asc" }], select: { id: true } });
      for (const [i, r] of rest.entries()) await tx.leadStage.update({ where: { id: r.id }, data: { sort: i } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "lead_stage.delete", entity: "lead_stage", entityId: id, ip: a.ip, diff: { name: s.name, moved: moved.count, to: target?.name ?? null } });
    });
    this.changed(a.tenantId);
  }
}
