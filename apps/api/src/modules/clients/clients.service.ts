import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { PG, pgErrorCode, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { type ClientBulk, type ClientCreate, type ClientFilter, clientFilterSchema, type ClientListQuery, type ClientNoteCreate, type ClientNoteUpdate, type ClientUpdate, phoneExample, type SegmentCreate, type SegmentUpdate, type TagCreate, type TagUpdate } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { normalisePhone } from "./import-format";

const notFound = (what: string, field?: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found`, ...(field ? { fields: { [field]: [`${what} not found`] } } : {}) });
const phoneTaken = (clientId?: string) =>
  new ConflictException({ code: "PHONE_TAKEN", message: "Another client has this phone number", fields: { phone: ["Another client has this phone number"] }, ...(clientId ? { details: { clientId } } : {}) });

const clientInclude = { clientTags: { include: { tag: true }, orderBy: { tag: { name: "asc" } } } } as const satisfies Prisma.ClientInclude;
type ClientRow = Prisma.ClientGetPayload<{ include: typeof clientInclude }>;

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
export const clientOut = (c: ClientRow) => ({
  id: c.id,
  firstName: c.firstName,
  lastName: c.lastName,
  name: [c.firstName, c.lastName].filter(Boolean).join(" "),
  phone: c.phoneE164,
  email: c.email,
  gender: c.gender,
  birthday: day(c.birthday),
  address: c.address,
  source: c.source,
  referredByClientId: c.referredByClientId,
  notes: c.notes,
  preferredStaffId: c.preferredStaffId,
  locale: c.locale,
  householdId: c.householdId,
  isPrimaryContact: c.isPrimaryContact,
  optInMarketing: c.optInMarketing,
  optInWhatsapp: c.optInWhatsapp,
  optInSms: c.optInSms,
  optInEmail: c.optInEmail,
  visitsCount: c.visitsCount,
  totalSpent: c.totalSpent.toFixed(2),
  lastVisitAt: c.lastVisitAt,
  noShowCount: c.noShowCount,
  loyaltyPoints: c.loyaltyPoints,
  walletBalance: c.walletBalance.toFixed(2),
  tags: c.clientTags.map((t) => ({ id: t.tag.id, name: t.tag.name, color: t.tag.color })),
  createdAt: c.createdAt,
});

const tagOut = (t: Prisma.TagGetPayload<object>, clients?: number) => ({ id: t.id, name: t.name, color: t.color, ...(clients !== undefined ? { clients } : {}) });
const noteInclude = { author: { select: { id: true, name: true } } } as const;
const noteOut = (n: Prisma.ClientNoteGetPayload<{ include: typeof noteInclude }>) => ({
  id: n.id,
  body: n.body,
  kind: n.kind,
  isPinned: n.isPinned,
  author: n.author ? { id: n.author.id, name: n.author.name } : null,
  createdAt: n.createdAt,
  updatedAt: n.updatedAt,
});

/** Fields of the create/update body that map 1:1 to columns. */
const columns = (d: ClientUpdate): Prisma.ClientUncheckedUpdateInput => {
  const out: Prisma.ClientUncheckedUpdateInput = {};
  if (d.firstName !== undefined) out.firstName = d.firstName;
  if (d.lastName !== undefined) out.lastName = d.lastName;
  if (d.phone !== undefined) out.phoneE164 = d.phone;
  if (d.email !== undefined) out.email = d.email;
  if (d.gender !== undefined) out.gender = d.gender;
  if (d.birthday !== undefined) out.birthday = d.birthday ? new Date(`${d.birthday}T00:00:00Z`) : null;
  for (const k of ["address", "source", "referredByClientId", "notes", "preferredStaffId", "locale", "optInMarketing", "optInWhatsapp", "optInSms", "optInEmail"] as const) {
    if (d[k] !== undefined) (out as Record<string, unknown>)[k] = d[k];
  }
  return out;
};

const DAY = 86_400_000;

/**
 * Clients (PLAN.md §6 "CRM / Clients"). Owners, managers and receptionists see every client (`clients.view`); staff see
 * only their own (`clients.own`: they are the preferred stylist, or served them). Changes need `clients.edit`.
 */
@Injectable()
export class ClientsService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** Which clients this caller may see. Someone with only `clients.own` and no staff profile sees none. */
  private scope(a: TenantAuth): Prisma.ClientWhereInput {
    if (a.perms.includes("clients.view")) return {};
    if (!a.perms.includes("clients.own")) throw new ForbiddenException({ code: "FORBIDDEN", message: "Missing permission: clients.view" });
    if (!a.staffId) return { id: { in: [] } };
    return { OR: [{ preferredStaffId: a.staffId }, { appointments: { some: { deletedAt: null, appointmentItems: { some: { staffId: a.staffId } } } } }] };
  }

  private async change<T>(a: TenantAuth, action: string, entity: string, fn: (tx: Tx) => Promise<{ out: T; entityId?: string; diff?: Prisma.InputJsonValue }>, clientId?: string): Promise<T> {
    let out: T;
    try {
      out = await this.tx(a, async (tx) => {
        const r = await fn(tx);
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action, entity, entityId: r.entityId, diff: r.diff, ip: a.ip });
        return r.out;
      });
    } catch (err) {
      // The per-salon unique phone index is the last word when two saves race past the check below.
      if (pgErrorCode(err) === PG.uniqueViolation && String((err as Error).message ?? "").includes("phone")) throw phoneTaken();
      throw err;
    }
    this.realtime.toTenant(a.tenantId, "clients.changed", clientId ? { id: clientId } : {});
    return out;
  }

  /** 404 unless this caller may see that client (other salons, removed clients and, for staff, other people's clients). */
  async visible(tx: Tx, a: TenantAuth, id: string) {
    return this.client(tx, a, id);
  }

  private async client(tx: Tx, a: TenantAuth, id: string) {
    const c = await tx.client.findFirst({ where: { AND: [{ tenantId: a.tenantId, id, deletedAt: null }, this.scope(a)] }, include: clientInclude });
    if (!c) throw notFound("Client");
    return c;
  }

  /**
   * A phone typed the local way ("416-555-0123", "(416) 555 0123") is read in the salon's country and kept in E.164, as
   * a client import does (Phase 17); one that can't be read is refused with an example from the salon's country.
   */
  private async localPhone<T extends { phone?: string | null }>(tx: Tx, tenantId: string, d: T): Promise<T> {
    if (!d.phone || /^\+[1-9]\d{6,14}$/.test(d.phone)) return d;
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { country: true } });
    const e164 = normalisePhone(d.phone, t.country);
    if (!e164) {
      const message = `Enter a valid phone number, e.g. ${phoneExample(t.country)}`;
      throw new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { phone: [message] } });
    }
    return { ...d, phone: e164 };
  }

  /** A phone number belongs to one client per salon (families: the others go in the same household without one). */
  private async phoneFree(tx: Tx, tenantId: string, phone: string | null | undefined, except?: string) {
    if (!phone) return;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:client-phone:${phone}`}, 0))`;
    const other = await tx.client.findFirst({ where: { tenantId, phoneE164: phone, deletedAt: null, ...(except ? { id: { not: except } } : {}) }, select: { id: true } });
    if (other) throw phoneTaken(other.id);
  }

  /** Links must point into this salon: a foreign or removed id is 404 on its field, like any id that doesn't exist. */
  private async checkLinks(tx: Tx, tenantId: string, d: ClientUpdate, self?: string) {
    if (d.referredByClientId) {
      if (d.referredByClientId === self) throw notFound("Client", "referredByClientId");
      if (!(await tx.client.findFirst({ where: { tenantId, id: d.referredByClientId, deletedAt: null }, select: { id: true } }))) throw notFound("Client", "referredByClientId");
    }
    if (d.preferredStaffId && !(await tx.staff.findFirst({ where: { tenantId, id: d.preferredStaffId, deletedAt: null }, select: { id: true } })))
      throw notFound("Staff member", "preferredStaffId");
    if (d.tagIds?.length) {
      const ids = [...new Set(d.tagIds)];
      const found = await tx.tag.count({ where: { tenantId, id: { in: ids }, deletedAt: null } });
      if (found !== ids.length) throw notFound("Tag", "tagIds");
    }
  }

  private async setTags(tx: Tx, tenantId: string, clientId: string, tagIds: string[]) {
    await tx.clientTag.deleteMany({ where: { tenantId, clientId } });
    if (tagIds.length) await tx.clientTag.createMany({ data: [...new Set(tagIds)].map((tagId) => ({ tenantId, clientId, tagId })) });
  }

  /* ---------------- list ---------------- */

  /** The filter as a Prisma where (birthday month needs SQL, so it is resolved to ids first). */
  async where(tx: Tx, a: TenantAuth, f: ClientFilter): Promise<Prisma.ClientWhereInput> {
    const and: Prisma.ClientWhereInput[] = [{ tenantId: a.tenantId, deletedAt: null }, this.scope(a)];
    const text = (f.q ?? "").trim();
    // A phone number typed with spaces or dashes ("+1 416 555-0100") is one search, not several words.
    const phoneShaped = /^[\d\s+()\-.]+$/.test(text) && text.replace(/\D/g, "").length >= 3;
    if (phoneShaped) and.push({ phoneE164: { contains: text.replace(/\D/g, "") } });
    for (const raw of phoneShaped ? [] : text.split(/\s+/).filter(Boolean).slice(0, 5)) {
      const digits = raw.replace(/\D/g, "");
      // Prisma passes LIKE wildcards through: "%" or "_" typed by a user must match themselves, not everything.
      const word = raw.replace(/[\\%_]/g, "\\$&");
      and.push({
        OR: [
          { firstName: { contains: word, mode: "insensitive" } },
          { lastName: { contains: word, mode: "insensitive" } },
          { email: { contains: word, mode: "insensitive" } },
          ...(digits.length >= 3 ? [{ phoneE164: { contains: digits } }] : []),
        ],
      });
    }
    // Any of the tags (a client tagged VIP or Bridal shows for "VIP, Bridal").
    if (f.tagIds?.length) and.push({ clientTags: { some: { tagId: { in: f.tagIds } } } });
    if (f.gender) and.push({ gender: f.gender });
    if (f.preferredStaffId) and.push({ preferredStaffId: f.preferredStaffId });
    if (f.optIn) and.push({ [`optIn${f.optIn[0]!.toUpperCase()}${f.optIn.slice(1)}`]: true });
    if (f.minVisits !== undefined) and.push({ visitsCount: { gte: f.minVisits } });
    if (f.maxVisits !== undefined) and.push({ visitsCount: { lte: f.maxVisits } });
    if (f.minSpent !== undefined) and.push({ totalSpent: { gte: new Prisma.Decimal(f.minSpent) } });
    const now = Date.now();
    if (f.seenWithinDays) and.push({ lastVisitAt: { gte: new Date(now - f.seenWithinDays * DAY) } });
    if (f.notSeenDays) and.push({ OR: [{ lastVisitAt: null }, { lastVisitAt: { lt: new Date(now - f.notSeenDays * DAY) } }] });
    if (f.createdFrom) and.push({ createdAt: { gte: new Date(`${f.createdFrom}T00:00:00Z`) } });
    if (f.createdTo) and.push({ createdAt: { lt: new Date(Date.parse(`${f.createdTo}T00:00:00Z`) + DAY) } });
    if (f.birthdayMonth) {
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM clients WHERE tenant_id = ${a.tenantId}::uuid AND deleted_at IS NULL AND EXTRACT(MONTH FROM birthday) = ${f.birthdayMonth}`;
      and.push({ id: { in: rows.map((r) => r.id) } });
    }
    return { AND: and };
  }

  list(a: TenantAuth, q: ClientListQuery) {
    return this.tx(a, async (tx) => {
      const where: Prisma.ClientWhereInput = q.segmentId
        ? { AND: [await this.where(tx, a, q), await this.where(tx, a, (await this.segment(tx, a.tenantId, q.segmentId, "segmentId")).filter)] }
        : await this.where(tx, a, q);
      const dir = q.dir ?? (q.sort === "name" ? "asc" : "desc");
      const orderBy: Prisma.ClientOrderByWithRelationInput[] =
        q.sort === "name"
          ? [{ firstName: dir }, { lastName: { sort: dir, nulls: "last" } }]
          : q.sort === "lastVisitAt"
            ? [{ lastVisitAt: { sort: dir, nulls: "last" } }]
            : [{ [q.sort]: dir }];
      const [rows, total] = await Promise.all([
        tx.client.findMany({ where, include: clientInclude, orderBy: [...orderBy, { id: "asc" }], skip: (q.page - 1) * q.limit, take: q.limit }),
        tx.client.count({ where }),
      ]);
      return { data: rows.map(clientOut), total, page: q.page, limit: q.limit };
    });
  }

  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => clientOut(await this.client(tx, a, id)));
  }

  /* ---------------- create / update / remove ---------------- */

  create(a: TenantAuth, d: ClientCreate) {
    return this.change(a, "client.create", "client", async (tx) => {
      d = await this.localPhone(tx, a.tenantId, d);
      await this.checkLinks(tx, a.tenantId, d);
      await this.phoneFree(tx, a.tenantId, d.phone);
      const c = await tx.client.create({ data: { ...(columns(d) as Prisma.ClientUncheckedCreateInput), tenantId: a.tenantId, firstName: d.firstName } });
      if (d.tagIds) await this.setTags(tx, a.tenantId, c.id, d.tagIds);
      const out = clientOut(await tx.client.findFirstOrThrow({ where: { id: c.id }, include: clientInclude }));
      return { out, entityId: c.id, diff: { after: { name: out.name, phone: out.phone, email: out.email } } };
    });
  }

  update(a: TenantAuth, id: string, d: ClientUpdate) {
    return this.change(
      a,
      "client.update",
      "client",
      async (tx) => {
        const before = await this.client(tx, a, id);
        d = await this.localPhone(tx, a.tenantId, d);
        await this.checkLinks(tx, a.tenantId, d, id);
        if (d.phone !== undefined && d.phone !== before.phoneE164) await this.phoneFree(tx, a.tenantId, d.phone, id);
        await tx.client.update({ where: { id }, data: columns(d) });
        if (d.tagIds) await this.setTags(tx, a.tenantId, id, d.tagIds);
        const after = await tx.client.findFirstOrThrow({ where: { id }, include: clientInclude });
        const b = clientOut(before);
        const o = clientOut(after);
        const diff: Record<string, { from: unknown; to: unknown }> = {};
        for (const k of Object.keys(d) as (keyof typeof o)[]) {
          const key = k === ("tagIds" as string) ? "tags" : k;
          const from = JSON.stringify(b[key as keyof typeof b]);
          const to = JSON.stringify(o[key as keyof typeof o]);
          if (from !== to) diff[key] = { from: b[key as keyof typeof b], to: o[key as keyof typeof o] };
        }
        return { out: o, entityId: id, diff: diff as Prisma.InputJsonValue };
      },
      id,
    );
  }

  remove(a: TenantAuth, id: string) {
    return this.change(
      a,
      "client.delete",
      "client",
      async (tx) => {
        const c = await this.client(tx, a, id);
        // Removed clients keep their history (sales, appointments) but leave every list; the phone becomes free again.
        await tx.client.update({ where: { id }, data: { deletedAt: new Date() } });
        return { out: undefined, entityId: id, diff: { before: { name: [c.firstName, c.lastName].filter(Boolean).join(" "), phone: c.phoneE164 } } };
      },
      id,
    );
  }

  /* ---------------- tags ---------------- */

  listTags(a: TenantAuth) {
    return this.tx(a, async (tx) => {
      const scope = this.scope(a);
      const tags = await tx.tag.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, orderBy: { name: "asc" } });
      const counts = await tx.clientTag.groupBy({ by: ["tagId"], where: { tenantId: a.tenantId, client: { AND: [{ deletedAt: null }, scope] } }, _count: { _all: true } });
      const by = new Map(counts.map((c) => [c.tagId, c._count._all]));
      return { data: tags.map((t) => tagOut(t, by.get(t.id) ?? 0)) };
    });
  }

  /** Tag names are unique per salon ignoring case ("VIP" and "vip" would split the same clients). */
  private async tagNameFree(tx: Tx, tenantId: string, name: string, except?: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:tag-names`}, 0))`;
    const clash = await tx.tag.findFirst({ where: { tenantId, deletedAt: null, name: { equals: name, mode: "insensitive" }, ...(except ? { id: { not: except } } : {}) } });
    if (clash) throw new ConflictException({ code: "NAME_TAKEN", message: "A tag with this name already exists", fields: { name: ["A tag with this name already exists"] } });
  }

  createTag(a: TenantAuth, d: TagCreate) {
    return this.change(a, "tag.create", "tag", async (tx) => {
      await this.tagNameFree(tx, a.tenantId, d.name);
      const t = await tx.tag.create({ data: { tenantId: a.tenantId, name: d.name, color: d.color ?? null } });
      return { out: tagOut(t, 0), entityId: t.id, diff: { after: { name: t.name } } };
    });
  }

  updateTag(a: TenantAuth, id: string, d: TagUpdate) {
    return this.change(a, "tag.update", "tag", async (tx) => {
      const t = await tx.tag.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!t) throw notFound("Tag");
      if (d.name !== undefined) await this.tagNameFree(tx, a.tenantId, d.name, id);
      const u = await tx.tag.update({ where: { id }, data: { ...(d.name !== undefined ? { name: d.name } : {}), ...(d.color !== undefined ? { color: d.color } : {}) } });
      return { out: tagOut(u), entityId: id, diff: { from: { name: t.name, color: t.color }, to: { name: u.name, color: u.color } } };
    });
  }

  /** Removing a tag takes it off every client; the tag row goes (a tag is only a label, nothing else refers to it). */
  removeTag(a: TenantAuth, id: string) {
    return this.change(a, "tag.delete", "tag", async (tx) => {
      const t = await tx.tag.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!t) throw notFound("Tag");
      await tx.tag.delete({ where: { id } });
      return { out: undefined, entityId: id, diff: { before: { name: t.name } } };
    });
  }

  addTag(a: TenantAuth, clientId: string, tagId: string) {
    return this.change(
      a,
      "client.tag",
      "client",
      async (tx) => {
        await this.client(tx, a, clientId);
        if (!(await tx.tag.findFirst({ where: { tenantId: a.tenantId, id: tagId, deletedAt: null }, select: { id: true } }))) throw notFound("Tag", "tagId");
        await tx.clientTag.createMany({ data: [{ tenantId: a.tenantId, clientId, tagId }], skipDuplicates: true });
        return { out: clientOut(await this.client(tx, a, clientId)), entityId: clientId, diff: { added: tagId } };
      },
      clientId,
    );
  }

  untag(a: TenantAuth, clientId: string, tagId: string) {
    return this.change(
      a,
      "client.untag",
      "client",
      async (tx) => {
        await this.client(tx, a, clientId);
        const r = await tx.clientTag.deleteMany({ where: { tenantId: a.tenantId, clientId, tagId } });
        if (!r.count) throw notFound("Tag");
        return { out: clientOut(await this.client(tx, a, clientId)), entityId: clientId, diff: { removed: tagId } };
      },
      clientId,
    );
  }

  /* ---------------- notes ---------------- */

  listNotes(a: TenantAuth, clientId: string) {
    return this.tx(a, async (tx) => {
      await this.client(tx, a, clientId);
      const rows = await tx.clientNote.findMany({ where: { tenantId: a.tenantId, clientId, deletedAt: null }, include: noteInclude, orderBy: [{ isPinned: "desc" }, { createdAt: "desc" }] });
      return { data: rows.map(noteOut) };
    });
  }

  addNote(a: TenantAuth, clientId: string, d: ClientNoteCreate) {
    return this.change(
      a,
      "client.note.create",
      "client_note",
      async (tx) => {
        await this.client(tx, a, clientId);
        const n = await tx.clientNote.create({ data: { tenantId: a.tenantId, clientId, authorId: a.userId, body: d.body, kind: d.kind ?? "note", isPinned: d.isPinned ?? false }, include: noteInclude });
        return { out: noteOut(n), entityId: n.id, diff: { clientId, kind: n.kind } };
      },
      clientId,
    );
  }

  private async note(tx: Tx, a: TenantAuth, clientId: string, noteId: string) {
    await this.client(tx, a, clientId);
    const n = await tx.clientNote.findFirst({ where: { tenantId: a.tenantId, clientId, id: noteId, deletedAt: null } });
    if (!n) throw notFound("Note");
    return n;
  }

  updateNote(a: TenantAuth, clientId: string, noteId: string, d: ClientNoteUpdate) {
    return this.change(
      a,
      "client.note.update",
      "client_note",
      async (tx) => {
        const before = await this.note(tx, a, clientId, noteId);
        const n = await tx.clientNote.update({ where: { id: noteId }, data: d, include: noteInclude });
        return { out: noteOut(n), entityId: noteId, diff: { clientId, from: { body: before.body, kind: before.kind, isPinned: before.isPinned }, to: { body: n.body, kind: n.kind, isPinned: n.isPinned } } };
      },
      clientId,
    );
  }

  removeNote(a: TenantAuth, clientId: string, noteId: string) {
    return this.change(
      a,
      "client.note.delete",
      "client_note",
      async (tx) => {
        const n = await this.note(tx, a, clientId, noteId);
        await tx.clientNote.update({ where: { id: noteId }, data: { deletedAt: new Date() } });
        return { out: undefined, entityId: noteId, diff: { clientId, before: { body: n.body, kind: n.kind } } };
      },
      clientId,
    );
  }

  /* ---------------- saved segments ---------------- */

  /** A segment's stored filter, read through today's schema (a key it no longer knows is dropped, never trusted). */
  async segment(tx: Tx, tenantId: string, id: string, field?: string) {
    const s = await tx.segment.findFirst({ where: { tenantId, id, deletedAt: null } });
    if (!s) throw notFound("Segment", field);
    const p = clientFilterSchema.safeParse(s.filter);
    return { row: s, filter: p.success ? p.data : {} };
  }

  private async segmentOut(tx: Tx, a: TenantAuth, s: { row: Prisma.SegmentGetPayload<object>; filter: ClientFilter }) {
    return { id: s.row.id, name: s.row.name, filter: s.filter, clients: await tx.client.count({ where: await this.where(tx, a, s.filter) }), createdAt: s.row.createdAt };
  }

  private async segmentNameFree(tx: Tx, tenantId: string, name: string, except?: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:segment-names`}, 0))`;
    const clash = await tx.segment.findFirst({ where: { tenantId, deletedAt: null, name: { equals: name, mode: "insensitive" }, ...(except ? { id: { not: except } } : {}) } });
    if (clash) throw new ConflictException({ code: "NAME_TAKEN", message: "A segment with this name already exists", fields: { name: ["A segment with this name already exists"] } });
  }

  /** Tag ids inside a filter must be this salon's (a foreign id would just match nobody, but saying so is clearer). */
  private async checkFilter(tx: Tx, tenantId: string, f: ClientFilter) {
    if (f.tagIds?.length) {
      const ids = [...new Set(f.tagIds)];
      if ((await tx.tag.count({ where: { tenantId, id: { in: ids }, deletedAt: null } })) !== ids.length) throw notFound("Tag", "filter.tagIds");
    }
    if (f.preferredStaffId && !(await tx.staff.findFirst({ where: { tenantId, id: f.preferredStaffId, deletedAt: null }, select: { id: true } })))
      throw notFound("Staff member", "filter.preferredStaffId");
  }

  listSegments(a: TenantAuth) {
    return this.tx(a, async (tx) => {
      const rows = await tx.segment.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, orderBy: { name: "asc" } });
      const out = [];
      for (const row of rows) {
        const p = clientFilterSchema.safeParse(row.filter);
        out.push(await this.segmentOut(tx, a, { row, filter: p.success ? p.data : {} }));
      }
      return { data: out };
    });
  }

  getSegment(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => this.segmentOut(tx, a, await this.segment(tx, a.tenantId, id)));
  }

  createSegment(a: TenantAuth, d: SegmentCreate) {
    return this.change(a, "segment.create", "segment", async (tx) => {
      await this.segmentNameFree(tx, a.tenantId, d.name);
      await this.checkFilter(tx, a.tenantId, d.filter);
      const row = await tx.segment.create({ data: { tenantId: a.tenantId, name: d.name, filter: d.filter as Prisma.InputJsonValue } });
      return { out: await this.segmentOut(tx, a, { row, filter: d.filter }), entityId: row.id, diff: { after: { name: d.name, filter: d.filter } } as Prisma.InputJsonValue };
    });
  }

  updateSegment(a: TenantAuth, id: string, d: SegmentUpdate) {
    return this.change(a, "segment.update", "segment", async (tx) => {
      const before = await this.segment(tx, a.tenantId, id);
      if (d.name !== undefined) await this.segmentNameFree(tx, a.tenantId, d.name, id);
      if (d.filter) await this.checkFilter(tx, a.tenantId, d.filter);
      const row = await tx.segment.update({ where: { id }, data: { ...(d.name !== undefined ? { name: d.name } : {}), ...(d.filter ? { filter: d.filter as Prisma.InputJsonValue } : {}) } });
      return {
        out: await this.segmentOut(tx, a, { row, filter: d.filter ?? before.filter }),
        entityId: id,
        diff: { from: { name: before.row.name, filter: before.filter }, to: { name: row.name, filter: d.filter ?? before.filter } } as Prisma.InputJsonValue,
      };
    });
  }

  /** Campaigns that used it keep their history (the link is kept on the soft-deleted row). */
  removeSegment(a: TenantAuth, id: string) {
    return this.change(a, "segment.delete", "segment", async (tx) => {
      const s = await this.segment(tx, a.tenantId, id);
      await tx.segment.update({ where: { id }, data: { deletedAt: new Date() } });
      return { out: undefined, entityId: id, diff: { before: { name: s.row.name } } };
    });
  }

  /* ---------------- bulk actions ---------------- */

  bulk(a: TenantAuth, d: ClientBulk) {
    return this.change(a, `client.bulk.${d.action}`, "client", async (tx) => {
      if (d.filter) await this.checkFilter(tx, a.tenantId, d.filter);
      const where: Prisma.ClientWhereInput = d.ids ? { AND: [{ tenantId: a.tenantId, deletedAt: null, id: { in: [...new Set(d.ids)] } }, this.scope(a)] } : await this.where(tx, a, d.filter!);
      // Ids from another salon, or already removed, are simply not matched (never an error that confirms they exist).
      const ids = (await tx.client.findMany({ where, select: { id: true } })).map((r) => r.id);
      if (d.filter && ids.length !== d.expectedCount)
        throw new ConflictException({ code: "COUNT_CHANGED", message: `The list changed: ${ids.length} clients match now, not ${d.expectedCount}`, details: { matched: ids.length } });
      let affected = 0;
      if (d.action === "tag" || d.action === "untag") {
        if (!(await tx.tag.findFirst({ where: { tenantId: a.tenantId, id: d.tagId!, deletedAt: null }, select: { id: true } }))) throw notFound("Tag", "tagId");
        affected =
          d.action === "tag"
            ? (await tx.clientTag.createMany({ data: ids.map((clientId) => ({ tenantId: a.tenantId, clientId, tagId: d.tagId! })), skipDuplicates: true })).count
            : (await tx.clientTag.deleteMany({ where: { tenantId: a.tenantId, tagId: d.tagId!, clientId: { in: ids } } })).count;
      } else if (d.action === "delete") {
        affected = (await tx.client.updateMany({ where: { tenantId: a.tenantId, id: { in: ids }, deletedAt: null }, data: { deletedAt: new Date() } })).count;
      } else {
        const col = `optIn${d.channel![0]!.toUpperCase()}${d.channel!.slice(1)}` as "optInMarketing";
        affected = (await tx.client.updateMany({ where: { tenantId: a.tenantId, id: { in: ids }, [col]: true }, data: { [col]: false } })).count;
      }
      return { out: { matched: ids.length, affected }, diff: { action: d.action, tagId: d.tagId ?? null, channel: d.channel ?? null, matched: ids.length, affected, ids } };
    });
  }
}
