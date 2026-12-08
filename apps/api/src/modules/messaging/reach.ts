// Where a client's service messages go (Phase 17, acceptance #24, review of household members). A household member has
// no number of their own (a number belongs to one client per salon, clients/household.ts): their booking messages,
// reminders and e-bill go to the number's holder, by the holder's chat channels and WhatsApp opt-in, still addressed to
// the member by name (the caller renders the member's own first name). A client with their own number is unchanged.
import type { Tx } from "@salon/db";

export interface Reach {
  phoneE164: string | null;
  telegramChatId: string | null;
  viberUserId: string | null;
  optInWhatsapp: boolean;
}

/** The client's own reach, else (no number, in a household) the holder's: the household's member who has the number. */
export async function reachOf<C extends Reach & { id: string; householdId?: string | null }>(tx: Tx, tenantId: string, c: C): Promise<C & { viaHolderId: string | null }> {
  if (c.phoneE164 || !c.householdId) return { ...c, viaHolderId: null };
  const holder = await tx.client.findFirst({
    where: { tenantId, householdId: c.householdId, deletedAt: null, phoneE164: { not: null }, id: { not: c.id } },
    orderBy: [{ isPrimaryContact: "desc" }, { createdAt: "asc" }],
    select: { id: true, phoneE164: true, telegramChatId: true, viberUserId: true, optInWhatsapp: true },
  });
  if (!holder) return { ...c, viaHolderId: null };
  return { ...c, phoneE164: holder.phoneE164, telegramChatId: holder.telegramChatId, viberUserId: holder.viberUserId, optInWhatsapp: holder.optInWhatsapp, viaHolderId: holder.id };
}

/** The number a client's WhatsApp taps come from: their own, else their household holder's. */
export async function numberOf(tx: Tx, tenantId: string, c: { id: string; phoneE164: string | null; householdId?: string | null }): Promise<string | null> {
  if (c.phoneE164 || !c.householdId) return c.phoneE164;
  const holder = await tx.client.findFirst({
    where: { tenantId, householdId: c.householdId, deletedAt: null, phoneE164: { not: null }, id: { not: c.id } },
    orderBy: [{ isPrimaryContact: "desc" }, { createdAt: "asc" }],
    select: { phoneE164: true },
  });
  return holder?.phoneE164 ?? null;
}
