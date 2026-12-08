// Queueing a call for the AI to place (Phase 13, PLAN.md §2O "Outbound — calls the agent places"). The row waits in
// outbound_calls until the worker's voice.dial places it, which applies the calling rules (09:00–21:00 in the salon's
// zone, DND, opt-out, per-salon lines, retries). Shared by the "Call with AI" button (Dev B's calls routes), workflows
// and the voice scans. Ported in spirit from ai-agent-platform apps/api/src/modules/outbound-call/outbound-call.service.ts
// `create` (the customer must be the organisation's and have a phone; the row is created with its reason and
// scheduledAt) - changed: no agent or number is picked here (voice.dial picks the salon's live Twilio number when it
// dials), nothing is dialled here, and a dedupe key makes the same reason for the same thing queue once.
import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { type OutboundReason, type OutboundStatus, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { PRISMA } from "../../infra/infra.module";

export const OUTBOUND_SOURCES = ["manual", "workflow", "missed_call", "reminder_escalate", "staff_absence", "campaign"] as const;
export type OutboundSource = (typeof OUTBOUND_SOURCES)[number];

export interface QueueOutboundCall {
  clientId: string;
  reason: OutboundReason;
  /** When to call (default: now). The dialler moves it into calling hours. */
  scheduledAt?: Date;
  source: OutboundSource;
  refType?: string | null;
  refId?: string | null;
  workflowRunId?: string | null;
  /** A voice campaign's call (source "campaign"). */
  campaignId?: string | null;
  /** The same key in one salon never queues a second call: the first row is returned. */
  dedupeKey?: string | null;
}

export interface QueuedOutboundCall {
  id: string;
  created: boolean;
  status: OutboundStatus;
  scheduledAt: Date;
}

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Client not found", fields: { clientId: ["Client not found"] } });

/** Inside the caller's transaction (already in the salon, RLS). */
export async function queueOutboundCallTx(tx: Tx, tenantId: string, input: QueueOutboundCall): Promise<QueuedOutboundCall> {
  const client = await tx.client.findFirst({ where: { tenantId, id: input.clientId, deletedAt: null }, select: { id: true, phoneE164: true } });
  if (!client) throw notFound();
  if (!client.phoneE164?.startsWith("+"))
    throw new BadRequestException({ code: "VALIDATION_ERROR", message: "This client has no phone number to call", fields: { clientId: ["This client has no phone number to call"] } });
  const select = { id: true, status: true, scheduledAt: true } as const;
  if (input.dedupeKey) {
    const existing = await tx.outboundCall.findFirst({ where: { tenantId, dedupeKey: input.dedupeKey }, select });
    if (existing) return { ...existing, created: false };
  }
  const data = {
    tenantId,
    clientId: client.id,
    reason: input.reason,
    scheduledAt: input.scheduledAt ?? new Date(),
    source: input.source,
    refType: input.refType ?? null,
    refId: input.refId ?? null,
    workflowRunId: input.workflowRunId ?? null,
    campaignId: input.campaignId ?? null,
    dedupeKey: input.dedupeKey ?? null,
  };
  if (!input.dedupeKey) return { ...(await tx.outboundCall.create({ data, select })), created: true };
  // Two at once with the same key: one row (the unique index), the other gets it.
  const made = await tx.outboundCall.createMany({ data: [data], skipDuplicates: true });
  const row = await tx.outboundCall.findFirstOrThrow({ where: { tenantId, dedupeKey: input.dedupeKey }, select });
  return { ...row, created: made.count === 1 };
}

/** Queues a call for the AI to place, in its own transaction. 404 for a client that isn't the salon's. */
export function queueOutboundCall(prisma: PrismaClient, tenantId: string, input: QueueOutboundCall): Promise<QueuedOutboundCall> {
  return withTenant(prisma, tenantId, (tx) => queueOutboundCallTx(tx, tenantId, input));
}

@Injectable()
export class OutboundService {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  queue(tenantId: string, input: QueueOutboundCall): Promise<QueuedOutboundCall> {
    return queueOutboundCall(this.prisma, tenantId, input);
  }
}
