// Query and body shapes of the Calls routes (Phase 13). Kept in the API: @salon/shared is another developer's package
// this phase. The filters follow ai-agent-platform's ListCallsQueryDto (voice/dto/call.dto.ts: page, limit, status,
// direction, dateFrom/dateTo) with our names (from/to are salon-local days, as the other list routes take days) and
// our call statuses (packages/db base.prisma CallStatus); the paging is our list routes' (page, limit, total).
import { dateSchema } from "@salon/shared";
import { z } from "zod";

export const CALL_STATUSES = ["queued", "ringing", "in_progress", "completed", "failed", "busy", "no_answer", "voicemail", "cancelled"] as const;
export const CALL_DIRECTIONS = ["inbound", "outbound"] as const;

const num = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

export const callListQuerySchema = z
  .object({
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    direction: z.enum(CALL_DIRECTIONS).optional(),
    status: z.enum(CALL_STATUSES).optional(),
    clientId: z.string().uuid().optional(),
    /** Part of the caller's or the called number. */
    q: z.string().trim().max(40).optional(),
    page: num(1, 100_000).default(1),
    limit: num(1, 100).default(25),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: "The end date is before the start date", path: ["to"] });
export type CallListQuery = z.infer<typeof callListQuerySchema>;

export const clientCallsQuerySchema = z.object({
  page: num(1, 100_000).default(1),
  limit: num(1, 100).default(25),
});
export type ClientCallsQuery = z.infer<typeof clientCallsQuerySchema>;

/**
 * The reasons the front desk may pick for "Call with AI" (packages/db OutboundReason, without the ones only the system
 * raises: a waitlist offer, a lead, a missed call, a staff absence and a campaign need what they refer to).
 */
export const MANUAL_CALL_REASONS = ["REMINDER", "FEEDBACK", "NO_SHOW", "REBOOK_DUE", "REACTIVATION", "PAYMENT_DUE", "PACKAGE_EXPIRY", "BIRTHDAY", "MANUAL"] as const;
/** Outbound calls still to be placed (packages/db OutboundStatus). */
export const WAITING_OUTBOUND = ["pending", "scheduled", "dialing"] as const;
export const outboundCallSchema = z.object({
  reason: z.enum(MANUAL_CALL_REASONS, { message: "Pick why the AI should call" }),
  /** When to call; missing or null: now. Not in the past (a minute's grace for clocks); the dialler moves it into calling hours. */
  scheduledAt: z
    .union([z.null(), z.string().datetime({ offset: true, message: "Use a date and time, e.g. 2026-12-08T15:00:00Z" })])
    .optional()
    .transform((v) => (v ? new Date(v) : undefined))
    .refine((d) => !d || d.getTime() >= Date.now() - 60_000, "Pick a time from now on")
    .refine((d) => !d || d.getTime() < Date.now() + 30 * 86_400_000, "At most 30 days ahead"),
});
export type OutboundCallBody = z.infer<typeof outboundCallSchema>;
