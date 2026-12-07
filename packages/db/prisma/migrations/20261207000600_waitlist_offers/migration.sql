-- Waitlist auto-offer (PLAN.md §C "waitlist with auto-offer", job `waitlist.offer`): the branch an entry is for, the
-- time and stylist it was offered and until when, the appointment it became, and a note.
ALTER TABLE "waitlist" ADD COLUMN "branch_id" UUID;
ALTER TABLE "waitlist" ADD COLUMN "offer_starts_at" TIMESTAMPTZ(3);
ALTER TABLE "waitlist" ADD COLUMN "offer_staff_id" UUID;
ALTER TABLE "waitlist" ADD COLUMN "offer_expires_at" TIMESTAMPTZ(3);
ALTER TABLE "waitlist" ADD COLUMN "appointment_id" UUID;
ALTER TABLE "waitlist" ADD COLUMN "notes" TEXT;

ALTER TABLE "waitlist" ADD CONSTRAINT "waitlist_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "waitlist" ADD CONSTRAINT "waitlist_offer_staff_id_fkey" FOREIGN KEY ("offer_staff_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "waitlist" ADD CONSTRAINT "waitlist_appointment_id_fkey" FOREIGN KEY ("appointment_id") REFERENCES "appointments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- An offer has a time and an end together, or neither.
ALTER TABLE "waitlist" ADD CONSTRAINT "waitlist_offer_complete" CHECK ((offer_starts_at IS NULL) = (offer_expires_at IS NULL));

-- The offer job reads a branch's waiting entries for a date, oldest first.
CREATE INDEX "waitlist_tenant_status_dates_idx" ON "waitlist"("tenant_id", "status", "date_from", "date_to");

SELECT app_secure_all();
