-- Look-alike client names in the current salon (app.tenant_id), for duplicate detection (PLAN.md §6 "merge duplicates").
--
-- Why a function: a self-join on the trigram % operator is only fast when the planner probes clients_name_trgm for each
-- client. With RLS the scan also carries tenant_id = app_current_tenant(), and when the statistics think a salon is
-- small (a new salon that just imported 5,000 clients, or one large salon among many small ones) the planner probes the
-- tenant index instead and compares every pair: 25M similarity() calls, 16 s. Here, as app_admin (BYPASSRLS), the inner
-- scan's tenant check is written so no index can serve it and sequential scans are off, which leaves the trigram index
-- as the only way in: one index probe per client, whatever the statistics say.
--
-- The index also skips GIN's pending list (fastupdate): with it on, rows added since the last vacuum sit in an unsorted
-- list that every search reads in full. 5,000 freshly imported clients made each probe 2 ms instead of 0.03 ms, so the
-- duplicate check after an import took 10 s. Writes now go into the index directly (a bulk import pays a little more).
ALTER INDEX clients_name_trgm SET (fastupdate = off);
DO $$ BEGIN PERFORM gin_clean_pending_list('clients_name_trgm'::regclass); END $$;

-- p_ids: only pairs that involve one of these clients (NULL = every pair). Pairs come back once, smaller id first.
CREATE OR REPLACE FUNCTION app_client_name_pairs(p_threshold real, p_ids uuid[] DEFAULT NULL)
RETURNS TABLE (a uuid, b uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
SET enable_seqscan = off
AS $$
DECLARE
  t uuid := app_current_tenant();
BEGIN
  IF t IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('pg_trgm.similarity_threshold', p_threshold::text, true);
  RETURN QUERY
    SELECT DISTINCT least(x.id, y.id), greatest(x.id, y.id)
    FROM clients x
    CROSS JOIN LATERAL (
      SELECT c.id
      FROM clients c
      WHERE (coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) % (coalesce(x.first_name, '') || ' ' || coalesce(x.last_name, ''))
        AND c.tenant_id::text = t::text
        AND c.deleted_at IS NULL
        AND c.id <> x.id
    ) y
    WHERE x.tenant_id = t AND x.deleted_at IS NULL AND (p_ids IS NULL OR x.id = ANY (p_ids));
END
$$;
ALTER FUNCTION app_client_name_pairs(real, uuid[]) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_client_name_pairs(real, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_client_name_pairs(real, uuid[]) TO app_user, app_admin;

SELECT app_secure_all();
