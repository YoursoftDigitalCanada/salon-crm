// Households: several clients on one phone number (a family; PLAN.md review log #3, acceptance #24). A number belongs to
// one client per salon (the holder, `phone_e164`); the others are in the holder's household (`household_id`) without a
// number of their own. The WhatsApp bot, the AI chat and the phone receptionist find everyone on the number here, ask
// which person a booking is for, and book for that person (or add someone new to the household when the client says
// so). Shared by ClientsService's household routes and the booking tools (salon-port.ts, wa-flow.service.ts).
import type { Tx } from "@salon/db";

export interface HouseholdPerson {
  id: string;
  firstName: string;
  lastName: string | null;
  locale: string | null;
  holdsNumber: boolean;
}

/** At most this many people on one number (a WhatsApp list shows 10 rows: 9 people and "Someone else"). */
export const HOUSEHOLD_MAX = 10;
export class HouseholdFullError extends Error {
  constructor() {
    super(`At most ${HOUSEHOLD_MAX} people can share one number`);
  }
}

const select = { id: true, firstName: true, lastName: true, locale: true, phoneE164: true, householdId: true } as const;

/** Everyone on this number (the holder first, then by age of the profile); [] when no client has it. */
export async function peopleOnNumber(tx: Tx, tenantId: string, phone: string | null | undefined): Promise<HouseholdPerson[]> {
  if (!phone?.startsWith("+")) return [];
  const holder = await tx.client.findFirst({ where: { tenantId, phoneE164: phone, deletedAt: null }, select });
  if (!holder) return [];
  const others = holder.householdId
    ? await tx.client.findMany({ where: { tenantId, householdId: holder.householdId, deletedAt: null, id: { not: holder.id } }, orderBy: [{ isPrimaryContact: "desc" }, { createdAt: "asc" }], take: 9, select })
    : [];
  return [holder, ...others].map((c) => ({ id: c.id, firstName: c.firstName, lastName: c.lastName, locale: c.locale, holdsNumber: c.id === holder.id }));
}

/** Lower case, no accents, no punctuation: "Léa " and "lea" are the same person. */
const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

/**
 * The person a name means: the full name, else a first name only one of them has. Null when it's nobody (or ambiguous).
 * `fullOnly` (someone new, review item 10): only the full name counts, so "Ana Silva" isn't taken for the household's Ana.
 */
export function personNamed(people: HouseholdPerson[], said: string | null | undefined, opts: { fullOnly?: boolean } = {}): HouseholdPerson | null {
  const s = fold(said ?? "");
  if (!s) return null;
  const full = people.filter((p) => fold([p.firstName, p.lastName].filter(Boolean).join(" ")) === s);
  if (full.length === 1) return full[0]!;
  if (opts.fullOnly) return null;
  const first = people.filter((p) => fold(p.firstName) === s || fold(p.firstName) === s.split(" ")[0]);
  return first.length === 1 ? first[0]! : null;
}

/**
 * A new person on the holder's number: their household is made when it's the first, the holder stays the number's
 * holder (primary contact), the new profile has no number. Returns the new client's id. The caller audits.
 */
export async function addToHousehold(tx: Tx, tenantId: string, holderId: string, d: { firstName: string; lastName?: string | null; birthday?: Date | null; locale?: string | null; source?: string }): Promise<string> {
  // The holder's row is locked first (review item 10): two adds at once can't both make a household, or pass the cap.
  await tx.$queryRaw`SELECT id FROM clients WHERE tenant_id = ${tenantId}::uuid AND id = ${holderId}::uuid FOR UPDATE`;
  const holder = await tx.client.findFirstOrThrow({ where: { tenantId, id: holderId, deletedAt: null }, select: { id: true, firstName: true, lastName: true, householdId: true } });
  let householdId = holder.householdId;
  if (householdId && (await tx.client.count({ where: { tenantId, householdId, deletedAt: null } })) >= HOUSEHOLD_MAX) throw new HouseholdFullError();
  if (!householdId) {
    const h = await tx.household.create({ data: { tenantId, name: holder.lastName ?? holder.firstName }, select: { id: true } });
    householdId = h.id;
    await tx.client.update({ where: { id: holder.id }, data: { householdId, isPrimaryContact: true } });
  }
  const c = await tx.client.create({
    data: { tenantId, firstName: d.firstName, lastName: d.lastName ?? null, birthday: d.birthday ?? null, locale: d.locale ?? null, householdId, isPrimaryContact: false, source: d.source ?? null },
    select: { id: true },
  });
  return c.id;
}

/**
 * Takes back a person `addToHousehold` just made, when the booking they were made for failed (review item 10): the
 * profile is removed (soft-deleted; it has nothing else) and a household left with fewer than two people ends.
 */
export async function removeAddedMember(tx: Tx, tenantId: string, memberId: string): Promise<void> {
  const m = await tx.client.findFirst({ where: { tenantId, id: memberId, deletedAt: null, phoneE164: null }, select: { householdId: true } });
  if (!m) return;
  await tx.client.update({ where: { id: memberId }, data: { deletedAt: new Date(), householdId: null } });
  if (!m.householdId) return;
  const left = await tx.client.count({ where: { tenantId, householdId: m.householdId, deletedAt: null } });
  if (left < 2) {
    await tx.client.updateMany({ where: { tenantId, householdId: m.householdId }, data: { householdId: null, isPrimaryContact: true } });
    await tx.household.updateMany({ where: { tenantId, id: m.householdId }, data: { deletedAt: new Date() } });
  }
}

/** What the AI is told when several people share the number: whom to ask about, and how to book for one of them. */
export function householdRule(people: HouseholdPerson[]): string | null {
  if (people.length < 2) return null;
  const names = people.map((p) => p.firstName).join(", ");
  return [
    `Several clients of the salon share this phone number: ${names}.`,
    `Before booking, ask who the booking is for (${names}, or someone else), and pass that first name as \`person\` to book_appointment.`,
    "If the name isn't one of them, ask again; if it's someone new, confirm their name with the client and book with `new_person: true` and the full name as `person`.",
    "Use only the chosen person's details.",
  ].join(" ");
}
