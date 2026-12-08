// The cash register of a branch (PLAN.md §2G "day-end cash register close (Z-report)", §5.7 register_sessions,
// Phase 8): open it with the float, put cash in or take it out during the day, count the drawer at closing. The
// Z-report adds up what the branch took while the register was open (by way of paying), what it gave back, the
// sales rung up on it with their tax lines and tips, and the cash the drawer should hold; closing keeps it as it was.
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { PG, pgErrorCode, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { fromCents, toCents } from "@salon/domain";
import type { CashMovementInput, RegisterCloseInput, RegisterListQuery, RegisterOpenInput } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import type { TaxLine } from "./sales.service";

const notFound = (what: string, field?: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found`, ...(field ? { fields: { [field]: [`${what} not found`] } } : {}) });
const invalid = (message: string, field: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });
const cents = (d: Prisma.Decimal | string | null | undefined) => (d == null ? 0 : toCents(new Prisma.Decimal(d).toFixed(2)));
const dec = (c: number) => new Prisma.Decimal(fromCents(c));
const money = (d: Prisma.Decimal | null) => (d == null ? null : new Prisma.Decimal(d).toFixed(2));

const include = { cashMovements: { orderBy: { createdAt: "asc" } } } satisfies Prisma.RegisterSessionInclude;
type SessionRow = Prisma.RegisterSessionGetPayload<{ include: typeof include }>;

const METHODS = ["cash", "card", "upi", "bank", "online", "gift_card", "wallet", "loyalty"] as const;

export interface ZReport {
  from: string;
  to: string;
  openingCash: string;
  /** Money taken and given back while the register was open, by way of paying. */
  methods: { method: string; payments: number; taken: string; refunded: string; net: string }[];
  takenTotal: string;
  refundedTotal: string;
  cashIn: string;
  cashOut: string;
  /** The float + cash taken − cash given back + cash put in − cash taken out. */
  expectedCash: string;
  /** Sales rung up on this register. */
  sales: { count: number; voided: number; subtotal: string; discounts: string; tax: string; tips: string; total: string; taxes: { code: string; name: string; rate: string; amount: string }[] };
  /** At closing: what was counted, and over (+) or short (−). */
  countedCash?: string;
  difference?: string;
}

@Injectable()
export class RegisterService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>) {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** The branch's open register, if any: new sales are rung up on it. */
  static openFor(tx: Tx, tenantId: string, branchId: string) {
    return tx.registerSession.findFirst({ where: { tenantId, branchId, status: "open" }, select: { id: true } });
  }

  /** The Z-report of a session up to `until` (now while it's open). */
  private async report(tx: Tx, s: SessionRow, until: Date): Promise<ZReport> {
    const inRange = { gte: s.openedAt, lt: until };
    const paid = await tx.payment.groupBy({
      by: ["method"],
      where: { tenantId: s.tenantId, deletedAt: null, createdAt: inRange, sale: { branchId: s.branchId } },
      _sum: { amount: true },
      _count: { _all: true },
    });
    const refunds = await tx.refund.findMany({
      where: { tenantId: s.tenantId, deletedAt: null, createdAt: inRange, payment: { sale: { branchId: s.branchId } } },
      select: { amount: true, payment: { select: { method: true } } },
    });
    const methods = METHODS.map((method) => {
      const p = paid.find((x) => x.method === method);
      const taken = cents(p?._sum.amount);
      const refunded = refunds.filter((r) => r.payment.method === method).reduce((a, r) => a + cents(r.amount), 0);
      return { method, payments: p?._count._all ?? 0, taken, refunded };
    }).filter((m) => m.payments || m.refunded);
    const move = (type: "cash_in" | "cash_out") =>
      s.cashMovements.filter((m) => m.type === type && m.createdAt < until).reduce((a, m) => a + cents(m.amount), 0);
    const cash = methods.find((m) => m.method === "cash");
    const expected = cents(s.openingCash) + (cash?.taken ?? 0) - (cash?.refunded ?? 0) + move("cash_in") - move("cash_out");

    const sales = await tx.sale.findMany({
      where: { tenantId: s.tenantId, registerSessionId: s.id, deletedAt: null, createdAt: { lt: until } },
      select: { status: true, subtotal: true, discountTotal: true, taxTotal: true, tipTotal: true, total: true, taxes: true },
    });
    const live = sales.filter((x) => x.status !== "void");
    const sum = (f: (x: (typeof live)[number]) => Prisma.Decimal) => fromCents(live.reduce((a, x) => a + cents(f(x)), 0));
    const taxes = new Map<string, { code: string; name: string; rate: string; cents: number }>();
    for (const x of live)
      for (const t of x.taxes as unknown as TaxLine[]) {
        const k = `${t.code}|${t.rate}`;
        const cur = taxes.get(k) ?? { code: t.code, name: t.name, rate: t.rate, cents: 0 };
        cur.cents += toCents(t.amount);
        taxes.set(k, cur);
      }
    return {
      from: s.openedAt.toISOString(),
      to: until.toISOString(),
      openingCash: fromCents(cents(s.openingCash)),
      methods: methods.map((m) => ({ method: m.method, payments: m.payments, taken: fromCents(m.taken), refunded: fromCents(m.refunded), net: fromCents(m.taken - m.refunded) })),
      takenTotal: fromCents(methods.reduce((a, m) => a + m.taken, 0)),
      refundedTotal: fromCents(methods.reduce((a, m) => a + m.refunded, 0)),
      cashIn: fromCents(move("cash_in")),
      cashOut: fromCents(move("cash_out")),
      expectedCash: fromCents(expected),
      sales: {
        count: live.length,
        voided: sales.length - live.length,
        subtotal: sum((x) => x.subtotal),
        discounts: sum((x) => x.discountTotal),
        tax: sum((x) => x.taxTotal),
        tips: sum((x) => x.tipTotal),
        total: sum((x) => x.total),
        taxes: [...taxes.values()].map((t) => ({ code: t.code, name: t.name, rate: t.rate, amount: fromCents(t.cents) })),
      },
    };
  }

  /** Names of the salon's people who opened, closed or moved cash (only this salon's members are looked up). */
  private async names(tx: Tx, tenantId: string, ids: (string | null)[]) {
    const want = [...new Set(ids.filter((x): x is string => Boolean(x)))];
    if (!want.length) return new Map<string, string>();
    const rows = await tx.membership.findMany({ where: { tenantId, userId: { in: want } }, select: { userId: true, user: { select: { name: true } } } });
    return new Map(rows.map((r) => [r.userId, r.user.name]));
  }

  private async present(tx: Tx, s: SessionRow, known?: Map<string, string>) {
    const report = s.status === "closed" && s.report ? (s.report as unknown as ZReport) : await this.report(tx, s, new Date());
    const who = known ?? (await this.names(tx, s.tenantId, [s.openedBy, s.closedBy, ...s.cashMovements.map((m) => m.createdBy)]));
    const name = (id: string | null) => (id ? (who.get(id) ?? null) : null);
    return {
      id: s.id,
      branchId: s.branchId,
      status: s.status,
      openingCash: money(s.openingCash)!,
      closingCash: money(s.closingCash),
      expectedCash: s.status === "closed" ? money(s.expectedCash) : report.expectedCash,
      difference: s.status === "closed" && s.closingCash && s.expectedCash ? fromCents(cents(s.closingCash) - cents(s.expectedCash)) : null,
      openedBy: s.openedBy,
      openedByName: name(s.openedBy),
      openedAt: s.openedAt.toISOString(),
      closedBy: s.closedBy,
      closedByName: name(s.closedBy),
      closedAt: s.closedAt?.toISOString() ?? null,
      note: s.closeNote,
      movements: s.cashMovements.map((m) => ({ id: m.id, type: m.type, amount: money(m.amount)!, reason: m.reason, createdBy: m.createdBy, createdByName: name(m.createdBy), createdAt: m.createdAt.toISOString() })),
      report,
    };
  }

  private async locked(tx: Tx, tenantId: string, id: string) {
    await tx.$queryRaw`SELECT id FROM register_sessions WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    const s = await tx.registerSession.findFirst({ where: { tenantId, id }, include });
    if (!s) throw notFound("Register session");
    return s;
  }

  /** POST /register-sessions */
  async open(a: TenantAuth, d: RegisterOpenInput) {
    try {
      const out = await this.tx(a, async (tx) => {
        const branch = d.branchId
          ? await tx.branch.findFirst({ where: { tenantId: a.tenantId, id: d.branchId, deletedAt: null } })
          : await tx.branch.findFirst({ where: { tenantId: a.tenantId, isDefault: true, deletedAt: null } });
        if (!branch) throw notFound("Branch", "branchId");
        if (!branch.isActive) throw invalid("This branch is closed", "branchId");
        const cur = await RegisterService.openFor(tx, a.tenantId, branch.id);
        if (cur) throw new ConflictException({ code: "REGISTER_OPEN", message: "This branch's register is already open: close it first", details: { sessionId: cur.id } });
        const s = await tx.registerSession.create({
          data: { tenantId: a.tenantId, branchId: branch.id, openingCash: d.openingCash, openedBy: a.userId || null, openedAt: new Date() },
          include,
        });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId || null, action: "register.open", entity: "register_session", entityId: s.id, ip: a.ip, diff: { branchId: branch.id, openingCash: money(s.openingCash) } });
        return this.present(tx, s);
      });
      this.realtime.toTenant(a.tenantId, "register.changed", { id: out.id });
      return out;
    } catch (err) {
      // Two tills opening the same branch at once: the one-open-register index lets one through.
      if (pgErrorCode(err) === PG.uniqueViolation) throw new ConflictException({ code: "REGISTER_OPEN", message: "This branch's register is already open: close it first" });
      throw err;
    }
  }

  /** POST /register-sessions/:id/cash */
  async cash(a: TenantAuth, id: string, d: CashMovementInput) {
    const out = await this.tx(a, async (tx) => {
      const s = await this.locked(tx, a.tenantId, id);
      if (s.status !== "open") throw new ConflictException({ code: "REGISTER_CLOSED", message: "This register is closed" });
      if (d.type === "cash_out") {
        const inDrawer = toCents((await this.report(tx, s, new Date())).expectedCash);
        if (toCents(d.amount) > inDrawer) throw invalid(`Only ${fromCents(Math.max(inDrawer, 0))} should be in the drawer`, "amount");
      }
      const m = await tx.cashMovement.create({ data: { tenantId: a.tenantId, registerSessionId: s.id, type: d.type, amount: d.amount, reason: d.reason, createdBy: a.userId || null } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId || null, action: `register.${d.type}`, entity: "register_session", entityId: s.id, ip: a.ip, diff: { movementId: m.id, amount: money(m.amount), reason: d.reason } });
      return this.present(tx, await tx.registerSession.findUniqueOrThrow({ where: { id: s.id }, include }));
    });
    this.realtime.toTenant(a.tenantId, "register.changed", { id });
    return out;
  }

  /** POST /register-sessions/:id/close: count the drawer; the Z-report is kept as it is now. */
  async close(a: TenantAuth, id: string, d: RegisterCloseInput) {
    const out = await this.tx(a, async (tx) => {
      const s = await this.locked(tx, a.tenantId, id);
      if (s.status !== "open") throw new ConflictException({ code: "REGISTER_CLOSED", message: "This register is already closed" });
      const now = new Date();
      const report = await this.report(tx, s, now);
      const counted = toCents(d.closingCash);
      const expected = toCents(report.expectedCash);
      const z: ZReport = { ...report, countedCash: fromCents(counted), difference: fromCents(counted - expected) };
      await tx.registerSession.update({
        where: { id: s.id },
        data: {
          status: "closed",
          closedAt: now,
          closedBy: a.userId || null,
          closingCash: dec(counted),
          expectedCash: dec(expected),
          closeNote: d.note ?? null,
          report: z as unknown as Prisma.InputJsonValue,
        },
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "register.close",
        entity: "register_session",
        entityId: s.id,
        ip: a.ip,
        diff: { expectedCash: z.expectedCash, countedCash: z.countedCash, difference: z.difference, takenTotal: z.takenTotal },
      });
      return this.present(tx, await tx.registerSession.findUniqueOrThrow({ where: { id: s.id }, include }));
    });
    this.realtime.toTenant(a.tenantId, "register.changed", { id });
    return out;
  }

  /** GET /register-sessions/current?branchId= : the branch's open register with its report so far, or null. */
  current(a: TenantAuth, branchId?: string) {
    return this.tx(a, async (tx) => {
      const branch = branchId
        ? await tx.branch.findFirst({ where: { tenantId: a.tenantId, id: branchId, deletedAt: null }, select: { id: true } })
        : await tx.branch.findFirst({ where: { tenantId: a.tenantId, isDefault: true, deletedAt: null }, select: { id: true } });
      if (!branch) throw notFound("Branch", "branchId");
      const s = await tx.registerSession.findFirst({ where: { tenantId: a.tenantId, branchId: branch.id, status: "open" }, include });
      return { session: s ? await this.present(tx, s) : null };
    });
  }

  /** GET /register-sessions/:id */
  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => {
      const s = await tx.registerSession.findFirst({ where: { tenantId: a.tenantId, id }, include });
      if (!s) throw notFound("Register session");
      return this.present(tx, s);
    });
  }

  /**
   * Several sessions at once, in the order of `ids` (Phase 15's Z-report list): one query for the sessions and one
   * for the names; a closed session's report is the one kept at closing, an open one's is worked out so far.
   */
  getMany(a: TenantAuth, ids: string[]) {
    return this.tx(a, async (tx) => {
      if (!ids.length) return [];
      const rows = await tx.registerSession.findMany({ where: { tenantId: a.tenantId, id: { in: ids } }, include });
      const who = await this.names(tx, a.tenantId, rows.flatMap((s) => [s.openedBy, s.closedBy, ...s.cashMovements.map((m) => m.createdBy)]));
      const byId = new Map(rows.map((s) => [s.id, s]));
      const data = [];
      for (const id of ids) {
        const s = byId.get(id);
        if (s) data.push(await this.present(tx, s, who));
      }
      return data;
    });
  }

  /** GET /register-sessions: newest first, in pages (`before` = the last one's id). */
  list(a: TenantAuth, f: RegisterListQuery) {
    return this.tx(a, async (tx) => {
      let cursor: { openedAt: Date; id: string } | null = null;
      if (f.before) {
        cursor = await tx.registerSession.findFirst({ where: { tenantId: a.tenantId, id: f.before }, select: { openedAt: true, id: true } });
        if (!cursor) throw invalid("Not a register session of this salon", "before");
      }
      const rows = await tx.registerSession.findMany({
        where: {
          tenantId: a.tenantId,
          ...(f.branchId ? { branchId: f.branchId } : {}),
          ...(f.status ? { status: f.status } : {}),
          ...(cursor ? { OR: [{ openedAt: { lt: cursor.openedAt } }, { openedAt: cursor.openedAt, id: { lt: cursor.id } }] } : {}),
        },
        include,
        orderBy: [{ openedAt: "desc" }, { id: "desc" }],
        take: f.limit + 1,
      });
      const page = rows.slice(0, f.limit);
      const data = [];
      for (const s of page) data.push(await this.present(tx, s));
      return { data, next: rows.length > f.limit ? page[page.length - 1]!.id : null };
    });
  }
}
