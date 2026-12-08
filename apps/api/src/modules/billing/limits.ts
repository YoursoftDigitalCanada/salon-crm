// Plan limits where the action happens (Phase 16, Dev A; PLAN.md §2A "Limits enforced per plan"). The count and the
// allowance are SQL's (app_plan_usage via @salon/db checkPlanLimit, which also locks the salon's metric for the
// transaction so two requests can't both take the last place). Over the limit: 403 LIMIT_REACHED with the numbers.
import { ForbiddenException } from "@nestjs/common";
import { checkPlanLimit, planUsage, type Tx, type UsageMetric } from "@salon/db";

const WHAT: Record<UsageMetric, [one: string, many: string]> = {
  staff: ["active staff member", "active staff members"],
  branches: ["branch", "branches"],
  aiMinutes: ["AI call minute this month", "AI call minutes this month"],
  sms: ["text message this month", "text messages this month"],
  whatsapp: ["WhatsApp conversation this month", "WhatsApp conversations this month"],
  phoneNumbers: ["phone number", "phone numbers"],
};

export function limitReached(metric: UsageMetric, used: number, limit: number) {
  const [one, many] = WHAT[metric];
  return new ForbiddenException({
    code: "LIMIT_REACHED",
    message: `Your plan includes ${limit} ${limit === 1 ? one : many}: upgrade it in Settings → Billing to add more`,
    details: { metric, used, limit },
  });
}

/** Throws 403 LIMIT_REACHED unless the salon's plan has room for `adding` more of `metric`. Inside the change's transaction. */
export async function assertPlanRoom(tx: Tx, tenantId: string, metric: UsageMetric, adding = 1): Promise<void> {
  const r = await checkPlanLimit(tx, tenantId, metric, adding);
  if (!r.ok && r.limit !== null) throw limitReached(metric, r.used, r.limit);
}

/**
 * The same question without the lock, for sends (a text, a WhatsApp message): the send holds its message's row while
 * it talks to the provider, and a salon-wide lock would queue every send behind it. Two sends at once can both take
 * the last unit (a monthly allowance, so at most a few over).
 */
export async function planRoomNow(tx: Tx, tenantId: string, metric: UsageMetric, adding = 1): Promise<{ ok: boolean; used: number; limit: number | null }> {
  const m = (await planUsage(tx, tenantId)).find((u) => u.metric === metric);
  if (!m || m.hardLimit === null) return { ok: true, used: m?.used ?? 0, limit: null };
  return { ok: m.used + adding <= m.hardLimit, used: m.used, limit: m.hardLimit };
}
