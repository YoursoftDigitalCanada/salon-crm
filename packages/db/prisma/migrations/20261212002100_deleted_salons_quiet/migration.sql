-- Phase 17 QA (Dev B; p17-devB-decisions.md D61-D62): a deleted salon (tenants.deleted_at set, waiting for its purge)
-- stays quiet. The lookups for requests that arrive without a salon and the cross-salon wake-ups no longer return it, so
-- a WhatsApp or voice webhook for it is acknowledged and dropped, and nothing queued for it is sent. Same bodies as
-- before plus the salon check; CREATE OR REPLACE keeps each function's owner and grants.
CREATE OR REPLACE FUNCTION app_tenant_by_phone_number(p_e164 text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT p.tenant_id FROM phone_numbers p JOIN tenants t ON t.id = p.tenant_id
   WHERE p.e164 = p_e164 AND p.deleted_at IS NULL AND t.deleted_at IS NULL
$$;
CREATE OR REPLACE FUNCTION app_tenant_by_wa_phone_id(p_phone_number_id text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT w.tenant_id FROM wa_accounts w JOIN tenants t ON t.id = w.tenant_id
   WHERE w.phone_number_id = p_phone_number_id AND w.deleted_at IS NULL AND t.deleted_at IS NULL
$$;
CREATE OR REPLACE FUNCTION app_notifications_waiting(p_limit int) RETURNS TABLE (tenant_id uuid, id uuid, next_attempt_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT n.tenant_id, n.id, n.next_attempt_at FROM notification_log n JOIN tenants t ON t.id = n.tenant_id
   WHERE n.status = 'queued' AND t.deleted_at IS NULL ORDER BY n.created_at LIMIT LEAST(GREATEST(p_limit, 0), 1000)
$$;
CREATE OR REPLACE FUNCTION app_conversations_wake(p_now timestamptz, p_limit int) RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.tenant_id, c.id FROM conversations c JOIN tenants t ON t.id = c.tenant_id
   WHERE c.status = 'snoozed' AND c.snoozed_until <= p_now AND c.deleted_at IS NULL AND t.deleted_at IS NULL
   ORDER BY c.snoozed_until LIMIT LEAST(GREATEST(p_limit, 0), 1000)
$$;

-- The purge's own record (QA item 4): always written, with no salon (it is gone) and the person who deleted it, or no
-- one when the salon was deleted outside the app. Row-level security only lets a person write their own salon-less
-- records, so the tenant jobs (the worker's login) write it through this function. The worker's alone.
CREATE OR REPLACE FUNCTION app_audit_tenant_purged(p_tenant uuid, p_user uuid, p_diff jsonb) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO audit_logs (tenant_id, user_id, impersonator_id, action, entity, entity_id, diff)
  VALUES (NULL, p_user, NULL, 'tenant.purged', 'tenant', p_tenant::text, p_diff)
$$;
ALTER FUNCTION app_audit_tenant_purged(uuid, uuid, jsonb) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_audit_tenant_purged(uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_audit_tenant_purged(uuid, uuid, jsonb) TO app_worker, app_admin;
