// Copied from ai-agent-platform apps/api/src/modules/lead/contact-resolver.service.ts (ContactResolver.resolve and
// isUniqueConstraintError). Changes for the salon CRM (Phase 14, "convert a lead to a client"): the contact is our
// `clients` row; it is matched on the phone (E.164 with the salon's country) first, then the email (citext, so any
// case), never a deleted client; an existing client is NOT overwritten (the agent updated it: a salon's client record
// is theirs); a new one is created from the lead's name, phone and email. The race the agent handles by re-finding
// after a unique violation is the same here (clients_tenant_phone_uq): inside our transaction the insert runs under a
// savepoint so the violation can be rolled back and the winner re-found; the salon's client-phone advisory lock
// (ClientsService.phoneFree takes the same one) makes that race rare in the first place.
import { pgErrorCode, PG, type Tx } from "@salon/db";
import { splitContactName } from "./lead-normalization";

export interface ResolveInput {
  tenantId: string;
  name: string;
  phoneE164: string | null;
  email: string | null;
  notes?: string | null;
}

async function find(tx: Tx, tenantId: string, phone: string | null, email: string | null) {
  if (phone) {
    const c = await tx.client.findFirst({ where: { tenantId, phoneE164: phone, deletedAt: null }, select: { id: true } });
    if (c) return c;
  }
  if (email) {
    const c = await tx.client.findFirst({ where: { tenantId, email, deletedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true } });
    if (c) return c;
  }
  return null;
}

/** The client for this person: found by phone, then email; else made. `created` says which. */
export async function resolveClient(tx: Tx, input: ResolveInput): Promise<{ id: string; created: boolean }> {
  const { tenantId, phoneE164: phone, email } = input;
  if (phone) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:client-phone:${phone}`}, 0))`;
  // An email-only convert races too (two leads with one email): the email lock, always taken after the phone lock (a
  // fixed order, so two converts can't wait on each other), lower-cased as clients.email is citext (Phase 14 review).
  if (email) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:client-email:${email.toLowerCase()}`}, 0))`;
  const existing = await find(tx, tenantId, phone, email);
  if (existing) return { id: existing.id, created: false };
  const { firstName, lastName } = splitContactName(input.name);
  await tx.$executeRawUnsafe("SAVEPOINT lead_convert");
  try {
    const c = await tx.client.create({
      data: { tenantId, firstName: firstName ?? input.name.trim(), lastName, phoneE164: phone, email, source: "lead", notes: input.notes ?? null },
      select: { id: true },
    });
    await tx.$executeRawUnsafe("RELEASE SAVEPOINT lead_convert");
    return { id: c.id, created: true };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT lead_convert");
    const raced = await find(tx, tenantId, phone, email);
    if (!raced) throw error;
    return { id: raced.id, created: false };
  }
}

function isUniqueConstraintError(error: unknown) {
  return pgErrorCode(error) === PG.uniqueViolation || (typeof error === "object" && error !== null && "code" in error && String((error as { code?: unknown }).code) === "P2002");
}
