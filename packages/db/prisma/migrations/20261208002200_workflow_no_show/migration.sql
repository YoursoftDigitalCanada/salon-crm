-- Phase 13: a workflow can start when a booking is marked as a no-show (`appointment.no_show`, run when the booking's
-- status changes to no_show, one run per booking); a no-show AI call (reason no_show) may only follow it.
ALTER TABLE "workflows" DROP CONSTRAINT "workflows_trigger_type_check";
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_trigger_type_check"
  CHECK (trigger_type IN ('appointment.completed', 'appointment.no_show', 'client.birthday', 'client.no_visit', 'client.rebook_due', 'client.package_expiring', 'client.membership_ending'));
