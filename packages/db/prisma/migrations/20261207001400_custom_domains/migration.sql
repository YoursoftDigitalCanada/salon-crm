-- Custom domains (PLAN.md §2D, §4 "Custom domains", Phase 7). A salon claims a domain (tenants.custom_domain, unique)
-- and proves it owns it with a DNS TXT record (domain_verified_at). An unverified claim gives no rights: when another
-- salon claims the same domain, the unverified claim is let go, so nobody can hold a domain they don't control (the
-- first to prove DNS ownership keeps it). Row-level security hides other salons' rows, hence a SECURITY DEFINER function
-- that can only clear a claim that is not verified.
CREATE OR REPLACE FUNCTION app_release_unverified_domain(p_host text, p_except uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE tenants SET custom_domain = NULL
   WHERE custom_domain = lower(p_host)::citext AND domain_verified_at IS NULL AND id <> p_except
$$;
ALTER FUNCTION app_release_unverified_domain(text, uuid) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_release_unverified_domain(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_release_unverified_domain(text, uuid) TO app_user, app_admin;

SELECT app_secure_all();
