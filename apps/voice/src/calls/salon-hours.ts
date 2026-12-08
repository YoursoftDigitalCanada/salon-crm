// Is the salon open now? (Phase 13 inbound mode "after_hours".) The same rule as the call's transfer tool in the API
// (apps/api/src/modules/ai/voice-tools.service.ts `transfer`, Phase 12): the branch the booking page puts first (the
// default, else the oldest active one), its hours for today's weekday in the branch's zone (one row per weekday and
// branch), outside its break, and no closure (that branch's or the salon's) covering today. Hours past midnight aren't
// modelled anywhere in the app (open before close), so neither here.
import type { Tx } from "@salon/db";

export async function salonOpenNow(tx: Tx, tenantId: string, now: Date): Promise<boolean> {
  const b = await tx.branch.findFirst({ where: { tenantId, deletedAt: null, isActive: true }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { id: true, timezone: true } });
  if (!b) return false;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: b.timezone, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday ?? "");
  const hhmm = `${parts.hour}:${parts.minute}`;
  const today = new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00Z`);
  const h = await tx.businessHour.findFirst({ where: { tenantId, branchId: b.id, weekday } });
  const closure = await tx.closure.findFirst({ where: { tenantId, deletedAt: null, OR: [{ branchId: null }, { branchId: b.id }], startsOn: { lte: today }, endsOn: { gte: today } }, select: { id: true } });
  return Boolean(!closure && h && !h.isClosed && h.openTime && h.closeTime && hhmm >= h.openTime && hhmm < h.closeTime && !(h.breakStart && h.breakEnd && hhmm >= h.breakStart && hhmm < h.breakEnd));
}
