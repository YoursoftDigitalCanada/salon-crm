// One-time backfill of leads.phone_e164 (Phase 14 review): the 20261209000200 migration only filled it for phones
// already stored as E.164, so older leads typed as "416-555-0100" were missed by convert, /search and /leads. At
// start-up the worker reads them in batches (app_leads_phone_backfill: every salon, by lead id) and normalises each
// with the salon's country, the same normaliser as a Lead Ads lead (./phone, kept in step with the API's by a parity
// test). Idempotent: only rows still null are written, and a number that can't be read stays null.
import { type PrismaClient, withTenant } from "@salon/db";
import { leadPhoneE164 } from "./phone";

export const BACKFILL_BATCH = 500;

export async function backfillLeadPhones(prisma: PrismaClient, batch = BACKFILL_BATCH): Promise<{ scanned: number; filled: number }> {
  let after: string | null = null;
  let scanned = 0;
  let filled = 0;
  for (;;) {
    const rows: Array<{ tenant_id: string; lead_id: string; phone: string; country: string | null }> =
      await prisma.$queryRaw`SELECT * FROM app_leads_phone_backfill(${after}::uuid, ${batch}::int)`;
    if (!rows.length) break;
    scanned += rows.length;
    after = rows[rows.length - 1]!.lead_id;
    const byTenant = new Map<string, Array<{ id: string; e164: string }>>();
    for (const r of rows) {
      const e164 = leadPhoneE164(r.phone, r.country);
      if (!e164) continue;
      byTenant.set(r.tenant_id, [...(byTenant.get(r.tenant_id) ?? []), { id: r.lead_id, e164 }]);
    }
    for (const [tenantId, list] of byTenant) {
      await withTenant(prisma, tenantId, async (tx) => {
        for (const l of list) filled += (await tx.lead.updateMany({ where: { tenantId, id: l.id, phoneE164: null }, data: { phoneE164: l.e164 } })).count;
      });
    }
    if (rows.length < batch) break;
  }
  return { scanned, filled };
}
