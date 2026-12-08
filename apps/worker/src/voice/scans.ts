// The voice scans that queue calls (Phase 13, ours: the agent has no salon bookings). Each finds its rows across
// salons through a SECURITY DEFINER function (ids only, as app_reminders_due) and queues the call inside that salon
// (RLS) once per dedupe key, so running a scan twice, or two workers at once, queues one call.
// - wa.reminder.escalate: the WhatsApp reminder of a booking went unanswered for the salon's set number of hours (the
//   live agent's reminder_call_after_hours; unset = off): an AI reminder call (REMINDER).
// - voice.staff_absence: a stylist's time off now covers bookings made before it: one AI call per affected client
//   (STAFF_ABSENCE_RESCHEDULE) about their first affected booking.
// - voice.waitlist_call (review gap): a waitlist offer still unanswered 30 minutes into its hold: one AI call
//   (WAITLIST_OFFER) per entry and offered time. The offer itself goes to one client at a time (review log #68), and
//   voice.dial checks the hold is still on before it dials (review item 4).
// The calls go out through voice.dial (calling hours, DND, retries).
import type { OutboundReason, PrismaClient } from "@salon/db";
import { withTenant } from "@salon/db";
import { waitlistCallKey } from "./dial";

export interface ScanResult {
  found: number;
  queued: number;
}

interface Queue {
  tenantId: string;
  clientId: string;
  reason: OutboundReason;
  source: string;
  refType: string;
  refId: string;
  dedupeKey: string;
}

async function queueAll(prisma: PrismaClient, rows: Queue[], now: Date): Promise<number> {
  let queued = 0;
  for (const r of rows) {
    const made = await withTenant(prisma, r.tenantId, (tx) =>
      tx.outboundCall.createMany({
        data: [{ tenantId: r.tenantId, clientId: r.clientId, reason: r.reason, source: r.source, refType: r.refType, refId: r.refId, dedupeKey: r.dedupeKey, scheduledAt: now }],
        skipDuplicates: true,
      }),
    );
    queued += made.count;
  }
  return queued;
}

export async function escalateUnansweredReminders(prisma: PrismaClient, now = new Date()): Promise<ScanResult> {
  const rows = await prisma.$queryRaw<Array<{ tenant_id: string; appointment_id: string; client_id: string }>>`
    SELECT tenant_id, appointment_id, client_id FROM app_reminders_unanswered(${now}, 1000)`;
  const queued = await queueAll(
    prisma,
    rows.map((r) => ({ tenantId: r.tenant_id, clientId: r.client_id, reason: "REMINDER", source: "reminder_escalate", refType: "appointment", refId: r.appointment_id, dedupeKey: `reminder_escalate:${r.appointment_id}` })),
    now,
  );
  return { found: rows.length, queued };
}

export async function callClientsOfAbsentStaff(prisma: PrismaClient, now = new Date()): Promise<ScanResult> {
  const rows = await prisma.$queryRaw<Array<{ tenant_id: string; time_off_id: string; client_id: string; appointment_id: string }>>`
    SELECT tenant_id, time_off_id, client_id, appointment_id FROM app_staff_absence_due(${now}, 1000)`;
  const queued = await queueAll(
    prisma,
    rows.map((r) => ({ tenantId: r.tenant_id, clientId: r.client_id, reason: "STAFF_ABSENCE_RESCHEDULE", source: "staff_absence", refType: "appointment", refId: r.appointment_id, dedupeKey: `staff_absence:${r.time_off_id}:${r.client_id}` })),
    now,
  );
  return { found: rows.length, queued };
}

export async function callUnansweredWaitlistOffers(prisma: PrismaClient, now = new Date()): Promise<ScanResult> {
  const rows = await prisma.$queryRaw<Array<{ tenant_id: string; waitlist_id: string; client_id: string; offer_starts_at: Date }>>`
    SELECT tenant_id, waitlist_id, client_id, offer_starts_at FROM app_waitlist_unanswered(${now}, 1000)`;
  const queued = await queueAll(
    prisma,
    rows.map((r) => ({ tenantId: r.tenant_id, clientId: r.client_id, reason: "WAITLIST_OFFER", source: "waitlist", refType: "waitlist", refId: r.waitlist_id, dedupeKey: waitlistCallKey(r.waitlist_id, r.offer_starts_at) })),
    now,
  );
  return { found: rows.length, queued };
}
