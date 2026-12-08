import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { availableSlots, localDate, minutesOf, pickLeastBusy } from "@salon/domain";
import { WAITLIST_OFFER_HOURS } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { openQueue, type OpenQueue } from "../../infra/queues";
import { EventsService } from "../messaging/events.service";
import { AvailabilityService } from "./availability.service";

const QUEUE = "waitlist";
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** The hours (local, [from, to)) each time-of-day choice means. */
const TIME_OF_DAY: Record<string, [number, number]> = {
  any: [0, 24 * 60],
  morning: [0, 12 * 60],
  afternoon: [12 * 60, 17 * 60],
  evening: [17 * 60, 24 * 60],
};
export const fitsTimeOfDay = (pref: string | null, time: string) => {
  const [from, to] = TIME_OF_DAY[pref ?? "any"] ?? [0, 24 * 60];
  const m = minutesOf(time);
  return m >= from && m < to;
};

/** Every date from `from` to `to`, both included ("YYYY-MM-DD"). */
export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY)
    out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}
const day = (d: Date) => d.toISOString().slice(0, 10);

type Passed = { staffId: string; startsAt: string }[];
export const passedOf = (v: unknown): Passed => (Array.isArray(v) ? (v as Passed) : []);
/** The list of turned-down times with this one added (the last 50 are kept). */
export function withPassed(v: unknown, staffId: string | null, startsAt: Date | null) {
  const list = passedOf(v);
  if (!staffId || !startsAt) return list;
  return [...list, { staffId, startsAt: startsAt.toISOString() }].slice(-50);
}

interface Job {
  tenantId: string;
}

/**
 * PLAN.md §9 `waitlist.offer`: when time frees up (a cancellation, a no-show, a move, a class taken off) the salon's
 * waitlist is gone through, oldest first. Each client still waiting is offered the first free time that fits what they
 * asked for (their days, time of day, stylist); it's held for them for WAITLIST_OFFER_HOURS, and nobody else on the
 * waitlist is offered the same stylist at the same time meanwhile. An offer not taken by then goes back to waiting and
 * the time passes to the next client. Entries whose last day has gone by are marked expired.
 *
 * The client is told at once (review log #68): on WhatsApp with "Book it" / "No thanks" (a tap books it or passes it
 * on, WaitlistService.fromWhatsApp), else by email and text; the offer also shows on the Waitlist page for the desk. A
 * call (the voice agent) comes with Phase 13.
 */
@Injectable()
export class WaitlistOffersService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Waitlist");
  private q?: OpenQueue<Job>;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    private readonly availability: AvailabilityService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly events: EventsService,
  ) {}

  onModuleInit() {
    this.q = openQueue<Job>(this.env, QUEUE, (d) => this.scan(d.tenantId), this.log);
  }

  async onModuleDestroy() {
    await this.q?.close();
  }

  /** Go through this salon's waitlist now, or at the instant `at`. Never throws: a missed run is caught next time. */
  async kick(tenantId: string, at?: number): Promise<void> {
    try {
      // One timed pass per salon and moment (an offer's end); passes on demand are never merged away.
      const opts = at
        ? { delay: Math.max(1000, at - Date.now()), jobId: `expire-${tenantId}-${at}` }
        : {};
      await this.q?.queue.add("waitlist.offer", { tenantId }, opts);
    } catch (err) {
      this.log.warn(`waitlist.offer not queued: ${String(err)}`);
    }
  }

  /** One pass over a salon's waitlist. Runs under a per-salon lock, so two passes never offer the same time twice. */
  async scan(tenantId: string): Promise<void> {
    const now = Date.now();
    const offered: string[] = [];
    const changed = await withTenant(this.prisma, tenantId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${tenantId}::text || 'waitlist', 0))`;
      const ids: string[] = [];
      const settings = await tx.bookingSettings.findFirst({ where: { tenantId } });

      // Offers nobody took in time go back to waiting; the time is free for the next client.
      const lapsed = await tx.waitlist.findMany({
        where: {
          tenantId,
          deletedAt: null,
          status: "offered",
          offerExpiresAt: { lte: new Date(now) },
        },
      });
      for (const w of lapsed) {
        await tx.waitlist.update({
          where: { id: w.id },
          data: {
            status: "waiting",
            offerStartsAt: null,
            offerStaffId: null,
            offerExpiresAt: null,
            passed: withPassed(w.passed, w.offerStaffId, w.offerStartsAt) as Prisma.InputJsonValue,
          },
        });
        await this.audit.write(tx, {
          tenantId,
          userId: null,
          action: "waitlist.offer_expired",
          entity: "waitlist",
          entityId: w.id,
          diff: { startsAt: w.offerStartsAt?.toISOString() ?? null, staffId: w.offerStaffId },
        });
        ids.push(w.id);
      }

      const open = await tx.waitlist.findMany({
        where: { tenantId, deletedAt: null, status: { in: ["waiting", "offered"] } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: { service: { select: { isActive: true, deletedAt: true } } },
      });
      // Times already held for someone on the waitlist.
      const held: { staffId: string; start: number; end: number }[] = [];
      for (const w of open)
        if (w.status === "offered" && w.offerStartsAt && w.offerStaffId) {
          const start = w.offerStartsAt.getTime();
          held.push({
            staffId: w.offerStaffId,
            start,
            end: start + (await this.lengthOf(tx, tenantId, w.serviceId)),
          });
        }

      const branches = new Map<string, { id: string; timezone: string }>();
      const branchOf = async (id: string | null) => {
        const key = id ?? "main";
        if (!branches.has(key)) {
          const b = await this.availability
            .branchFor(tx, tenantId, id ?? undefined)
            .catch(() => null);
          if (!b) return null;
          branches.set(key, { id: b.id, timezone: b.timezone });
        }
        return branches.get(key)!;
      };

      type Offer = { staffId: string; start: number; end: number };
      type Entry = (typeof open)[number];
      /** The first free time that fits what this client asked for, not held for anyone else, not one they turned down. */
      const search = async (
        w: Entry,
        branch: { id: string },
        today: string,
      ): Promise<Offer | null> => {
        const passed = passedOf(w.passed);
        const from = day(w.dateFrom) > today ? day(w.dateFrom) : today;
        for (const date of datesBetween(from, day(w.dateTo))) {
          const l = await this.availability
            .load(tx, tenantId, {
              branchId: branch.id,
              date,
              serviceIds: [w.serviceId],
              staffId: w.staffId ?? "any",
              now,
              mode: "staff",
            })
            .catch(() => null);
          if (!l) return null; // the service or stylist is gone
          for (const s of availableSlots(l.input).slots) {
            if (!fitsTimeOfDay(w.timePref, s.time)) continue;
            const free = s.options.filter(
              (o) =>
                !held.some(
                  (h) => h.staffId === o.staffId && h.start < s.endsAt && h.end > s.startsAt,
                ) &&
                !passed.some(
                  (p) => p.staffId === o.staffId && Date.parse(p.startsAt) === s.startsAt,
                ),
            );
            const pick = w.staffId
              ? free.find((o) => o.staffId === w.staffId)
              : pickLeastBusy(free, l.input.staff, {
                  start: s.startsAt - 12 * HOUR,
                  end: s.startsAt + 12 * HOUR,
                });
            if (pick) return { staffId: pick.staffId, start: s.startsAt, end: s.endsAt };
          }
        }
        return null;
      };
      const give = async (w: Entry, offer: Offer) => {
        const expires = new Date(Math.min(now + WAITLIST_OFFER_HOURS * HOUR, offer.start));
        await tx.waitlist.update({
          where: { id: w.id },
          data: {
            status: "offered",
            offeredAt: new Date(now),
            offerStartsAt: new Date(offer.start),
            offerStaffId: offer.staffId,
            offerExpiresAt: expires,
          },
        });
        held.push(offer);
        await this.audit.write(tx, {
          tenantId,
          userId: null,
          action: "waitlist.offer",
          entity: "waitlist",
          entityId: w.id,
          diff: {
            startsAt: new Date(offer.start).toISOString(),
            staffId: offer.staffId,
            expiresAt: expires.toISOString(),
          },
        });
        ids.push(w.id);
        offered.push(w.id);
      };

      // Clients looked at earlier in this pass for whom nothing fitted.
      const missed: { w: Entry; branch: { id: string }; today: string }[] = [];
      for (const w of open) {
        if (w.status !== "waiting") continue;
        const branch = await branchOf(w.branchId);
        if (!branch) continue;
        const today = localDate(now, branch.timezone);
        if (day(w.dateTo) < today) {
          await tx.waitlist.update({ where: { id: w.id }, data: { status: "expired" } });
          await this.audit.write(tx, {
            tenantId,
            userId: null,
            action: "waitlist.expired",
            entity: "waitlist",
            entityId: w.id,
            diff: { dateTo: day(w.dateTo) },
          });
          ids.push(w.id);
          continue;
        }
        if (settings && !settings.waitlistEnabled) continue;
        if (!w.service.isActive || w.service.deletedAt) continue;

        const offer = await search(w, branch, today);
        if (!offer) {
          missed.push({ w, branch, today });
          continue;
        }
        // Time can come free while a pass runs (a cancellation commits meanwhile). Before a later client gets
        // anything, the earlier ones who missed out are looked at again: oldest first, always.
        let earlier = false;
        for (let k = 0; k < missed.length; k++) {
          const m = missed[k]!;
          const theirs = await search(m.w, m.branch, m.today);
          if (theirs) {
            await give(m.w, theirs);
            missed.splice(k--, 1);
            earlier = true;
          }
        }
        const mine = earlier ? await search(w, branch, today) : offer;
        if (mine) await give(w, mine);
        else missed.push({ w, branch, today });
      }
      return ids;
    });

    if (changed.length) this.realtime.toTenant(tenantId, "waitlist.changed", { ids: changed });
    // Each client offered a time hears of it now (after the pass has committed, so a quick "Book it" finds it).
    for (const id of offered) await this.events.waitlistOffer(tenantId, id);
    // Come back when the next offer runs out.
    const next = await withTenant(this.prisma, tenantId, (tx) =>
      tx.waitlist.findFirst({
        where: { tenantId, deletedAt: null, status: "offered" },
        orderBy: { offerExpiresAt: "asc" },
        select: { offerExpiresAt: true },
      }),
    );
    if (next?.offerExpiresAt && changed.length)
      await this.kick(tenantId, next.offerExpiresAt.getTime() + 1000);
  }

  private async lengthOf(tx: Tx, tenantId: string, serviceId: string) {
    const s = await tx.service.findFirst({
      where: { tenantId, id: serviceId },
      select: { durationMin: true },
    });
    return (s?.durationMin ?? 30) * 60_000;
  }
}
