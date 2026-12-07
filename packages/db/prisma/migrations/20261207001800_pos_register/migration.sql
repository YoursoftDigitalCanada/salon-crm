-- Phase 8 cash register (PLAN.md §2G "day-end cash register close (Z-report)", §5.7). One open register per branch at a
-- time; closing keeps the Z-report as it was at that moment (later refunds of those sales don't rewrite it). Who
-- put cash in or took it out is kept on each movement. Money is never negative; a movement is more than zero.
ALTER TABLE register_sessions ADD COLUMN close_note text;
ALTER TABLE register_sessions ADD COLUMN report jsonb;
ALTER TABLE cash_movements ADD COLUMN created_by uuid;
ALTER TABLE "cash_movements" ADD CONSTRAINT "cash_movements_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE UNIQUE INDEX register_sessions_one_open_per_branch ON register_sessions (tenant_id, branch_id) WHERE status = 'open';
ALTER TABLE register_sessions ADD CONSTRAINT register_sessions_cash_not_negative CHECK (
  opening_cash >= 0 AND (closing_cash IS NULL OR closing_cash >= 0));
ALTER TABLE register_sessions ADD CONSTRAINT register_sessions_closed_has_time CHECK ((status = 'closed') = (closed_at IS NOT NULL));
ALTER TABLE cash_movements ADD CONSTRAINT cash_movements_amount_positive CHECK (amount > 0);
CREATE INDEX payments_tenant_created_idx ON payments (tenant_id, created_at);
CREATE INDEX refunds_tenant_created_idx ON refunds (tenant_id, created_at);

SELECT app_secure_all();
