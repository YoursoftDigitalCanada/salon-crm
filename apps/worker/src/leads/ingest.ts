// The meta-leads queue's job (Phase 14, PLAN.md §2F): one Facebook / Instagram Lead Ads lead, queued by the API's
// webhook (POST /hooks/meta-leads) with the salon, the Page and Meta's leadgen id. The lead is read from the Graph API
// with the salon's Page token (integrations, provider meta_leads, encrypted) and saved as a lead in the salon's first
// open stage, source "facebook"; the salon's owners and managers get an in-app notice (lead_new: a new Meta lead has no
// owner yet, so they are the ones to tell; to be confirmed).
// - The same leadgen id twice (Meta re-sends, two workers at once) is one lead: a lead already saved is not read again,
//   and the insert skips a duplicate on (tenant_id, meta_leadgen_id).
// - A Page that is no longer the salon's (disconnected, or another Page now) is skipped.
// - A token Meta no longer accepts, or a permission Meta refuses (code 10, 200-299), marks the integration `error` (the
//   Integrations page says why and asks to connect again) and the job ends; any other error Meta says won't work again
//   is thrown as BullMQ's UnrecoverableError (no retries); a temporary Graph failure throws, so BullMQ tries again
//   (5 attempts, exponential backoff).
// - With the salon's crm module off the lead is not stored and nobody is told (logged and counted; the job completes).
import { ChannelError, type Fetch } from "@salon/channels";
import { type PrismaClient, withTenant } from "@salon/db";
import type { MetaLeadJob, RelayMessage } from "@salon/shared";
import { UnrecoverableError } from "bullmq";
import { decrypt } from "./crypto";
import { fetchMetaLead, leadFromFields, MetaPermissionDenied, MetaTokenExpired } from "./graph";
import { heads, notifyUsers } from "./notify";
import { leadPhoneE164 } from "./phone";

export interface MetaLeadDeps {
  prisma: PrismaClient;
  /** ENCRYPTION_KEY, as the API's. */
  encryptionKey: string;
  /** The Graph API (CHANNELS_MODE=live) or the stand-in. */
  fetch: Fetch;
  /** Tells the dashboards (through the API) once the transaction has committed. */
  publish?: (m: RelayMessage) => Promise<void>;
  log?: (m: string) => void;
}

export type MetaLeadResult =
  | { outcome: "created"; leadId: string; notified: number }
  | { outcome: "duplicate"; leadId: string | null }
  | { outcome: "not_connected" }
  | { outcome: "crm_off" }
  | { outcome: "token_expired" }
  | { outcome: "permission_denied" };

const PROVIDER = "meta_leads";
/** Leads not stored because the salon's crm module is off (since this process started). */
let skippedCrmOff = 0;
export const crmOffSkips = () => skippedCrmOff;

export async function ingestMetaLead(deps: MetaLeadDeps, job: MetaLeadJob): Promise<MetaLeadResult> {
  const { prisma } = deps;
  const { tenantId, leadgenId } = job;
  const state = await withTenant(prisma, tenantId, async (tx) => ({
    modules: (await tx.tenant.findUnique({ where: { id: tenantId }, select: { enabledModules: true } }))?.enabledModules ?? [],
    existing: await tx.lead.findFirst({ where: { tenantId, metaLeadgenId: leadgenId }, select: { id: true } }),
    page: await tx.metaLeadPage.findFirst({ where: { tenantId } }),
    integration: await tx.integration.findFirst({ where: { tenantId, provider: PROVIDER, deletedAt: null } }),
  }));
  if (state.existing) return { outcome: "duplicate", leadId: state.existing.id };
  if (!state.page || state.page.pageId !== job.pageId || !state.integration?.configEnc || state.integration.status === "disconnected") return { outcome: "not_connected" };
  // Leads live under the crm module (Phase 14 review): with it off, the lead is not stored and nobody is told; the job
  // completes (Meta won't send it again) and the skip is logged and counted.
  if (!state.modules.includes("crm")) {
    skippedCrmOff++;
    deps.log?.(`[worker] meta lead ${leadgenId}: salon ${tenantId} has the crm module off; not stored (${skippedCrmOff} skipped since start)`);
    return { outcome: "crm_off" };
  }
  let pageToken: string;
  try {
    pageToken = (JSON.parse(decrypt(deps.encryptionKey, state.integration.configEnc)) as { pageToken: string }).pageToken;
  } catch {
    // A sealed token this key can't open won't open next time either.
    throw new UnrecoverableError("The saved Meta Leads token can't be read (ENCRYPTION_KEY changed?)");
  }

  let data;
  try {
    data = await fetchMetaLead(deps.fetch, pageToken, leadgenId);
  } catch (err) {
    if (err instanceof MetaTokenExpired || err instanceof MetaPermissionDenied) {
      const outcome = err instanceof MetaTokenExpired ? "token_expired" : "permission_denied";
      // The reason the Integrations card shows is this audit row's action (MetaLeadsService.view).
      await withTenant(prisma, tenantId, async (tx) => {
        await tx.integration.update({ where: { id: state.integration!.id }, data: { status: "error" } });
        await tx.auditLog.createMany({ data: [{ tenantId, userId: null, action: `meta_leads.${outcome}`, entity: "integration", entityId: state.integration!.id, diff: { pageId: job.pageId, pageName: state.page!.pageName } }] });
      });
      deps.log?.(`[worker] meta lead ${leadgenId}: Facebook refused the Page token for salon ${tenantId} (${outcome}); integration marked error`);
      await deps.publish?.({ tenantId, event: "settings.changed", payload: { area: "integrations" } });
      return { outcome };
    }
    // Anything Meta says won't work again is not retried (BullMQ stops at UnrecoverableError); temporary failures are.
    if (err instanceof ChannelError && !err.retryable) throw new UnrecoverableError(err.message);
    throw err;
  }

  const person = leadFromFields(data.fields);
  const out = await withTenant(prisma, tenantId, async (tx) => {
    const [tenant, stage] = await Promise.all([
      tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { country: true } }),
      tx.leadStage.findFirst({ where: { tenantId, deletedAt: null, kind: "open" }, orderBy: [{ sort: "asc" }, { createdAt: "asc" }] }),
    ]);
    const made = await tx.lead.createMany({
      data: [
        {
          tenantId,
          name: person.name,
          phone: person.phone,
          phoneE164: leadPhoneE164(person.phone, tenant.country),
          email: person.email,
          source: "facebook",
          stageId: stage?.id ?? null,
          notes: person.notes,
          metaLeadgenId: leadgenId,
          metaFormId: data.formId ?? job.formId,
          metaPageId: job.pageId,
          ...(data.createdTime && !Number.isNaN(Date.parse(data.createdTime.replace(/\+0000$/, "Z"))) ? { createdAt: new Date(data.createdTime.replace(/\+0000$/, "Z")) } : {}),
        },
      ],
      skipDuplicates: true,
    });
    const lead = await tx.lead.findFirstOrThrow({ where: { tenantId, metaLeadgenId: leadgenId }, select: { id: true } });
    if (!made.count) return { outcome: "duplicate" as const, leadId: lead.id };
    await tx.auditLog.createMany({ data: [{ tenantId, userId: null, action: "lead.create", entity: "lead", entityId: lead.id, diff: { name: person.name, source: "facebook", stage: stage?.name ?? null } }] });
    const told = await notifyUsers(tx, { tenantId, userIds: await heads(tx, tenantId), type: "lead_new", title: `New lead from Facebook: ${person.name}`, link: `/deals/${lead.id}` });
    return { outcome: "created" as const, leadId: lead.id, notified: told.userIds.length };
  });
  if (out.outcome === "created") {
    await deps.publish?.({ tenantId, event: "leads.changed", payload: { id: out.leadId } });
    await deps.publish?.({ tenantId, event: "activity.changed" });
  }
  return out;
}
