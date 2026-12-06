/** Postgres SQLSTATEs the application maps to HTTP responses. */
export const PG = {
  uniqueViolation: "23505",
  foreignKeyViolation: "23503",
  checkViolation: "23514",
  notNullViolation: "23502",
  exclusionViolation: "23P01", // also raised by the group-capacity check: slot taken -> 409
  rlsViolation: "42501",
} as const;

interface MaybePrismaError {
  code?: unknown;
  meta?: { driverAdapterError?: { cause?: { originalCode?: unknown; code?: unknown; kind?: unknown } } };
}

/**
 * The SQLSTATE behind a Prisma error raised through the pg driver adapter, or null.
 * Prisma folds some codes into its own (P2002 unique, P2003 FK), so those are mapped back.
 */
export function pgErrorCode(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const e = err as MaybePrismaError;
  const cause = e.meta?.driverAdapterError?.cause;
  const original = cause?.originalCode ?? cause?.code;
  if (typeof original === "string" && /^[0-9A-Z]{5}$/.test(original)) return original;
  if (cause?.kind === "UniqueConstraintViolation" || e.code === "P2002") return PG.uniqueViolation;
  if (cause?.kind === "ForeignKeyConstraintViolation" || e.code === "P2003") return PG.foreignKeyViolation;
  if (cause?.kind === "NullConstraintViolation" || e.code === "P2011") return PG.notNullViolation;
  return null;
}
