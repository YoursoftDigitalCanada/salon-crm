// A client's household on the client page (Phase 17, acceptance #24): who shares their number, "Add family member on
// this number" (a new profile in the holder's household, without a number of its own) and unlinking one. Each change is
// audited. Reading needs what reading the client needs (ClientsService.visible); changes need `clients.edit`.
import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { HouseholdMemberCreate, HouseholdView } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { ClientsService } from "./clients.service";
import { addToHousehold, HOUSEHOLD_MAX, HouseholdFullError } from "./household";

const fullName = (c: { firstName: string; lastName: string | null }) => [c.firstName, c.lastName].filter(Boolean).join(" ");

@Injectable()
export class HouseholdService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly clients: ClientsService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** Everyone in this client's household, the number's holder first; just the client when they're alone. */
  private async view(tx: Tx, tenantId: string, c: { id: string; householdId: string | null }): Promise<HouseholdView> {
    const rows = c.householdId
      ? await tx.client.findMany({ where: { tenantId, householdId: c.householdId, deletedAt: null }, orderBy: [{ isPrimaryContact: "desc" }, { createdAt: "asc" }], take: 20, select: { id: true, firstName: true, lastName: true, phoneE164: true } })
      : await tx.client.findMany({ where: { tenantId, id: c.id }, select: { id: true, firstName: true, lastName: true, phoneE164: true } });
    const holder = rows.find((r) => r.phoneE164) ?? null;
    const sorted = holder ? [holder, ...rows.filter((r) => r.id !== holder.id)] : rows;
    return { phone: holder?.phoneE164 ?? null, members: sorted.map((r) => ({ id: r.id, name: fullName(r), firstName: r.firstName, lastName: r.lastName, holdsNumber: r.id === holder?.id })) };
  }

  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => this.view(tx, a.tenantId, await this.clients.visible(tx, a, id)));
  }

  /** "Add family member on this number": the client (or their household) must have a number to share. */
  async add(a: TenantAuth, id: string, d: HouseholdMemberCreate) {
    const out = await this.tx(a, async (tx) => {
      const c = await this.clients.visible(tx, a, id);
      const now = await this.view(tx, a.tenantId, c);
      const holder = now.members.find((m) => m.holdsNumber);
      if (!holder) throw new BadRequestException({ code: "NO_NUMBER", message: "This client has no phone number to share: add one first" });
      const full = () => new BadRequestException({ code: "HOUSEHOLD_FULL", message: `At most ${HOUSEHOLD_MAX} people can share one number` });
      if (now.members.length >= HOUSEHOLD_MAX) throw full();
      let memberId: string;
      try {
        memberId = await addToHousehold(tx, a.tenantId, holder.id, { firstName: d.firstName, lastName: d.lastName ?? null, birthday: d.birthday ? new Date(`${d.birthday}T00:00:00Z`) : null, locale: d.locale ?? null, source: "family member" });
      } catch (err) {
        // Another add got in first (the holder's row is locked, then counted again).
        if (err instanceof HouseholdFullError) throw full();
        throw err;
      }
      const after = await this.view(tx, a.tenantId, await tx.client.findFirstOrThrow({ where: { id: memberId }, select: { id: true, householdId: true } }));
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "client.household.add", entity: "client", entityId: memberId, diff: { holder: holder.id, phone: now.phone, name: fullName({ firstName: d.firstName, lastName: d.lastName ?? null }) }, ip: a.ip });
      return { ...after, added: memberId };
    });
    this.realtime.toTenant(a.tenantId, "clients.changed", { id });
    return out;
  }

  /**
   * Takes one person out of the household: they stay a client, without a number. The number's holder can't leave while
   * others share it (they would be left with no number); the last one left with the holder ends the household.
   */
  async unlink(a: TenantAuth, id: string, memberId: string) {
    const out = await this.tx(a, async (tx) => {
      const c = await this.clients.visible(tx, a, id);
      const m = await this.clients.visible(tx, a, memberId);
      if (!c.householdId || m.householdId !== c.householdId) throw new BadRequestException({ code: "NOT_IN_HOUSEHOLD", message: "This person isn't in the household" });
      if (m.phoneE164) throw new BadRequestException({ code: "HOLDS_NUMBER", message: "The number's holder stays: unlink the others instead" });
      await tx.client.update({ where: { id: m.id }, data: { householdId: null, isPrimaryContact: true } });
      const left = await tx.client.findMany({ where: { tenantId: a.tenantId, householdId: c.householdId, deletedAt: null }, select: { id: true } });
      if (left.length < 2) {
        await tx.client.updateMany({ where: { tenantId: a.tenantId, householdId: c.householdId }, data: { householdId: null, isPrimaryContact: true } });
        await tx.household.updateMany({ where: { tenantId: a.tenantId, id: c.householdId }, data: { deletedAt: new Date() } });
      }
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "client.household.unlink", entity: "client", entityId: m.id, diff: { household: c.householdId, name: fullName(m) }, ip: a.ip });
      const self = await tx.client.findFirstOrThrow({ where: { id: c.id === m.id ? memberId : c.id }, select: { id: true, householdId: true } });
      return this.view(tx, a.tenantId, self);
    });
    this.realtime.toTenant(a.tenantId, "clients.changed", { id });
    return out;
  }
}
