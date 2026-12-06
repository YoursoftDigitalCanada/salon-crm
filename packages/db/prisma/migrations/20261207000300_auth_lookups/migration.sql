-- Invitation links arrive without a tenant: find the salon from the token hash (open, unexpired invites only).
CREATE OR REPLACE FUNCTION app_tenant_by_invitation(p_hash text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT tenant_id FROM invitations WHERE token_hash = p_hash AND accepted_at IS NULL AND expires_at > now()
$$;
ALTER FUNCTION app_tenant_by_invitation(text) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_tenant_by_invitation(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_tenant_by_invitation(text) TO app_user, app_admin;

-- "My salons" for the signed-in user (app.user_id). Only the user's own memberships; only display fields.
CREATE OR REPLACE FUNCTION app_my_tenants()
RETURNS TABLE (tenant_id uuid, name text, slug text, status text, logo_url text, role text, member_status text, joined_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id, t.name, t.slug::text, t.status::text, t.logo_url, m.role::text, m.status::text, m.created_at
  FROM memberships m JOIN tenants t ON t.id = m.tenant_id
  WHERE m.user_id = app_current_user() AND t.deleted_at IS NULL
  ORDER BY m.created_at
$$;
ALTER FUNCTION app_my_tenants() OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_my_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_my_tenants() TO app_user, app_admin;

-- One open invitation per email per salon.
CREATE UNIQUE INDEX invitations_open_email_uq ON invitations (tenant_id, email) WHERE accepted_at IS NULL;

SELECT app_secure_all();
