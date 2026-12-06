-- Tenant isolation, integrity rules and helper functions (PLAN.md §4, §5.12).
-- Everything here is written as reusable functions so later migrations can call
-- app_secure_all() after adding tables; the db test suite fails if any table is missed.

-- ---------------------------------------------------------------------------
-- Current tenant (set per transaction by db.tenant() in packages/db/src/tenant.ts)
-- '' -> NULL: after a transaction-local set_config, the setting reads '' rather than NULL.
CREATE OR REPLACE FUNCTION app_current_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid
$$;

-- Signed-in user, set alongside the tenant (or alone for "my salons" before a tenant is chosen).
CREATE OR REPLACE FUNCTION app_current_user() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.user_id', true), '')::uuid
$$;

-- Tables with tenant_id whose policy is written by hand below instead of the standard one.
CREATE OR REPLACE FUNCTION app_platform_tables() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['memberships','audit_logs']
$$;

CREATE OR REPLACE FUNCTION app_tenant_tables() RETURNS SETOF text
LANGUAGE sql STABLE AS $$
  SELECT c.table_name::text
  FROM information_schema.columns c
  JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
  WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND t.table_type = 'BASE TABLE'
    AND c.table_name <> ALL (app_platform_tables())
  ORDER BY 1
$$;

-- ---------------------------------------------------------------------------
-- 1. Row-level security on every tenant table
CREATE OR REPLACE FUNCTION app_secure_tenant_tables() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE tbl text;
BEGIN
  FOR tbl IN SELECT app_tenant_tables() LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
      tbl);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. tenant_id always references tenants(id); 3. composite (tenant_id, x_id) FKs between tenant tables
CREATE OR REPLACE FUNCTION app_harden_tenant_fks() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE r record; cname text;
BEGIN
  -- every tenant_id column -> tenants(id) ON DELETE CASCADE
  FOR r IN
    SELECT c.table_name::text AS tbl
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
    WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND t.table_type = 'BASE TABLE'
      AND NOT EXISTS (
        SELECT 1 FROM pg_constraint k
        WHERE k.conrelid = format('public.%I', c.table_name)::regclass AND k.contype = 'f'
          AND k.confrelid = 'public.tenants'::regclass
      )
  LOOP
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE',
                   r.tbl, r.tbl || '_tenant_fk');
  END LOOP;

  -- for each single-column FK child.col -> parent.id where both are tenant tables, add (tenant_id, col) -> parent(tenant_id, id)
  FOR r IN
    SELECT ch.relname::text AS child, pa.relname::text AS parent, att.attname::text AS col
    FROM pg_constraint k
    JOIN pg_class ch ON ch.oid = k.conrelid
    JOIN pg_class pa ON pa.oid = k.confrelid
    JOIN pg_attribute att ON att.attrelid = k.conrelid AND att.attnum = k.conkey[1]
    WHERE k.contype = 'f' AND array_length(k.conkey, 1) = 1
      AND ch.relnamespace = 'public'::regnamespace
      AND ch.relname::text IN (SELECT app_tenant_tables())
      AND pa.relname::text IN (SELECT app_tenant_tables())
      AND att.attname <> 'tenant_id'
  LOOP
    cname := 'tfk_' || left(md5(r.child || '.' || r.col), 24);
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = cname) THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (tenant_id, %I) REFERENCES %I (tenant_id, id)',
                     r.child, cname, r.col, r.parent);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 4. updated_at maintained by the database too (raw SQL and triggers bypass Prisma's @updatedAt)
CREATE OR REPLACE FUNCTION app_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION app_attach_touch_triggers() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE tbl text;
BEGIN
  FOR tbl IN
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'updated_at'
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_touch_updated_at' AND tgrelid = format('public.%I', tbl)::regclass) THEN
      EXECUTE format('CREATE TRIGGER trg_touch_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION app_touch_updated_at()', tbl);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Grants. app_user = application role (RLS applies). app_admin = super-admin + lookups (BYPASSRLS).
-- Roles are created by scripts/setup-local.mjs locally and by infra in production; create NOLOGIN placeholders if missing.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN CREATE ROLE app_user NOLOGIN NOBYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin') THEN CREATE ROLE app_admin NOLOGIN BYPASSRLS; END IF;
END $$;

CREATE OR REPLACE FUNCTION app_grant_all() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  GRANT USAGE ON SCHEMA public TO app_user, app_admin;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user, app_admin;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user, app_admin;
  -- The audit log is append-only for the application.
  REVOKE UPDATE, DELETE ON audit_logs FROM app_user;
  -- Migration bookkeeping is not the application's business.
  REVOKE ALL ON _prisma_migrations FROM app_user, app_admin;
END $$;

-- One call that every later migration ends with.
CREATE OR REPLACE FUNCTION app_secure_all() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app_secure_tenant_tables();
  PERFORM app_harden_tenant_fks();
  PERFORM app_attach_touch_triggers();
  PERFORM app_grant_all();
END $$;

-- ---------------------------------------------------------------------------
-- 5. No double booking (PLAN.md §5.6): blocked_range includes the service's buffers.
CREATE OR REPLACE FUNCTION app_set_blocked_range() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE b_before int; b_after int; v_capacity int; v_count int;
BEGIN
  SELECT buffer_before_min, buffer_after_min, capacity INTO b_before, b_after, v_capacity
  FROM services WHERE id = NEW.service_id;
  NEW.blocked_range := tstzrange(
    NEW.starts_at - make_interval(mins => coalesce(b_before, 0)),
    NEW.ends_at + make_interval(mins => coalesce(b_after, 0)),
    '[)');
  -- Group services (capacity > 1) share the staff member's time: the exclusion constraint cannot count,
  -- so they skip it and are counted here under a per-staff lock (same rule as the reference app).
  IF coalesce(v_capacity, 1) > 1 THEN
    NEW.blocks_staff := false;
    IF NEW.deleted_at IS NULL AND NEW.status NOT IN ('cancelled', 'no_show') THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text || NEW.staff_id::text, 0));
      SELECT count(*) INTO v_count FROM appointment_items
       WHERE tenant_id = NEW.tenant_id AND staff_id = NEW.staff_id AND id <> NEW.id
         AND deleted_at IS NULL AND status NOT IN ('cancelled', 'no_show')
         AND blocked_range && NEW.blocked_range;
      IF v_count >= v_capacity THEN
        RAISE EXCEPTION 'slot_already_booked' USING ERRCODE = '23P01';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_appointment_items_blocked_range
  BEFORE INSERT OR UPDATE OF starts_at, ends_at, service_id, staff_id, status, deleted_at ON appointment_items
  FOR EACH ROW EXECUTE FUNCTION app_set_blocked_range();

ALTER TABLE appointment_items ALTER COLUMN blocked_range SET NOT NULL;
ALTER TABLE appointment_items ADD CONSTRAINT appointment_items_time_order CHECK (ends_at > starts_at);
ALTER TABLE appointment_items ADD CONSTRAINT appointment_items_no_staff_overlap
  EXCLUDE USING gist (tenant_id WITH =, staff_id WITH =, blocked_range WITH &&)
  WHERE (blocks_staff AND deleted_at IS NULL AND status NOT IN ('cancelled', 'no_show'));
ALTER TABLE appointment_items ADD CONSTRAINT appointment_items_no_resource_overlap
  EXCLUDE USING gist (tenant_id WITH =, resource_id WITH =, blocked_range WITH &&)
  WHERE (resource_id IS NOT NULL AND deleted_at IS NULL AND status NOT IN ('cancelled', 'no_show'));

-- ---------------------------------------------------------------------------
-- 6. Data sanity checks
ALTER TABLE appointments      ADD CONSTRAINT appointments_time_order    CHECK (ends_at > starts_at);
ALTER TABLE class_sessions    ADD CONSTRAINT class_sessions_time_order  CHECK (ends_at > starts_at AND capacity > 0);
ALTER TABLE staff_time_off    ADD CONSTRAINT staff_time_off_time_order  CHECK (ends_at > starts_at);
ALTER TABLE closures          ADD CONSTRAINT closures_date_order        CHECK (ends_on >= starts_on);
ALTER TABLE waitlist          ADD CONSTRAINT waitlist_date_order        CHECK (date_to >= date_from);
ALTER TABLE business_hours    ADD CONSTRAINT business_hours_weekday     CHECK (weekday BETWEEN 0 AND 6);
ALTER TABLE staff_shifts      ADD CONSTRAINT staff_shifts_weekday       CHECK (weekday BETWEEN 0 AND 6);
ALTER TABLE reviews           ADD CONSTRAINT reviews_rating_range       CHECK (rating BETWEEN 1 AND 5);
ALTER TABLE call_summaries    ADD CONSTRAINT call_summaries_rating      CHECK (rating IS NULL OR rating BETWEEN 1 AND 5);
ALTER TABLE services          ADD CONSTRAINT services_positive          CHECK (duration_min > 0 AND buffer_before_min >= 0 AND buffer_after_min >= 0 AND price >= 0 AND capacity > 0);
ALTER TABLE coupons           ADD CONSTRAINT coupons_positive           CHECK (value >= 0 AND min_spend >= 0 AND used_count >= 0 AND (type <> 'percent' OR value <= 100));
ALTER TABLE gift_cards        ADD CONSTRAINT gift_cards_balance         CHECK (balance >= 0 AND balance <= initial_amount);
ALTER TABLE payments          ADD CONSTRAINT payments_amount_positive   CHECK (amount > 0);
ALTER TABLE tax_rates         ADD CONSTRAINT tax_rates_range            CHECK (rate >= 0 AND rate <= 100);
ALTER TABLE tenants           ADD CONSTRAINT tenants_slug_format        CHECK (slug::text ~ '^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$');

-- Soft-delete aware uniqueness (a deleted product's SKU can be reused).
CREATE UNIQUE INDEX products_tenant_sku_uq     ON products (tenant_id, sku)     WHERE sku IS NOT NULL AND sku <> '' AND deleted_at IS NULL;
CREATE UNIQUE INDEX products_tenant_barcode_uq ON products (tenant_id, barcode) WHERE barcode IS NOT NULL AND barcode <> '' AND deleted_at IS NULL;
-- One client per phone number per salon (CSV import dedups on it).
CREATE UNIQUE INDEX clients_tenant_phone_uq   ON clients (tenant_id, phone_e164) WHERE phone_e164 IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX branches_one_default_uq    ON branches (tenant_id) WHERE is_default AND deleted_at IS NULL;
-- Fuzzy client search (name / phone / email) for duplicate detection and the ⌘K palette.
CREATE INDEX clients_name_trgm  ON clients USING gin ((coalesce(first_name, '') || ' ' || coalesce(last_name, '')) gin_trgm_ops);
CREATE INDEX clients_phone_trgm ON clients USING gin (phone_e164 gin_trgm_ops);

-- ---------------------------------------------------------------------------
-- 7. Gap-free per-tenant counters (receipt numbers, booking references). Row lock = no duplicates under concurrency.
CREATE OR REPLACE FUNCTION app_next_counter(p_key text) RETURNS bigint
LANGUAGE sql AS $$
  INSERT INTO tenant_counters (tenant_id, key, value)
  VALUES (app_current_tenant(), p_key, 1)
  ON CONFLICT (tenant_id, key) DO UPDATE SET value = tenant_counters.value + 1
  RETURNING value
$$;

-- GST invoice numbers: one gap-free series per POS device per financial year (PLAN.md §5.2).
CREATE OR REPLACE FUNCTION app_next_invoice_no(p_device uuid, p_fy text) RETURNS text
LANGUAGE sql AS $$
  UPDATE invoice_series SET next_no = next_no + 1
  WHERE device_id = p_device AND fy = p_fy
  RETURNING prefix || lpad((next_no - 1)::text, 6, '0')
$$;

-- ---------------------------------------------------------------------------
-- 8. Stock level follows the movements ledger
CREATE OR REPLACE FUNCTION app_apply_stock_movement() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO stock_levels (tenant_id, product_id, branch_id, qty)
  VALUES (NEW.tenant_id, NEW.product_id, NEW.branch_id, NEW.qty_change)
  ON CONFLICT (product_id, branch_id) DO UPDATE SET qty = stock_levels.qty + EXCLUDED.qty;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_stock_movements_apply AFTER INSERT ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION app_apply_stock_movement();

-- 9. Client stats are recomputed from paid sales whenever a sale's status, client or total changes,
-- so refunds and voids correct them too (loyalty + commission rows are written by the POS service, Phase 8).
CREATE OR REPLACE FUNCTION app_recompute_client_stats(p_tenant uuid, p_client uuid) RETURNS void
LANGUAGE sql AS $$
  UPDATE clients c SET
    visits_count  = s.visits,
    total_spent   = s.spent,
    last_visit_at = s.last_at
  FROM (
    SELECT count(*)::int AS visits, coalesce(sum(total), 0) AS spent, max(coalesce(closed_at, created_at)) AS last_at
    FROM sales WHERE tenant_id = p_tenant AND client_id = p_client AND status = 'paid' AND deleted_at IS NULL
  ) s
  WHERE c.id = p_client AND c.tenant_id = p_tenant
$$;

CREATE OR REPLACE FUNCTION app_sale_client_stats() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.client_id IS NOT NULL
     AND (TG_OP = 'DELETE' OR OLD.client_id IS DISTINCT FROM NEW.client_id) THEN
    PERFORM app_recompute_client_stats(OLD.tenant_id, OLD.client_id);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.client_id IS NOT NULL THEN
    PERFORM app_recompute_client_stats(NEW.tenant_id, NEW.client_id);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER trg_sales_client_stats AFTER INSERT OR DELETE OR UPDATE OF status, client_id, total, deleted_at ON sales
  FOR EACH ROW EXECUTE FUNCTION app_sale_client_stats();

-- ---------------------------------------------------------------------------
-- 10. Tenant lookups for requests that arrive without a tenant (webhooks, public pages). PLAN.md §4.
-- SECURITY DEFINER + owned by app_admin (BYPASSRLS); they return only the tenant id.
CREATE OR REPLACE FUNCTION app_tenant_by_slug(p_slug text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT id FROM tenants WHERE slug = p_slug::citext AND deleted_at IS NULL
$$;
CREATE OR REPLACE FUNCTION app_tenant_by_host(p_host text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT id FROM tenants WHERE custom_domain = lower(p_host)::citext AND domain_verified_at IS NOT NULL AND deleted_at IS NULL
$$;
CREATE OR REPLACE FUNCTION app_tenant_by_phone_number(p_e164 text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT tenant_id FROM phone_numbers WHERE e164 = p_e164 AND deleted_at IS NULL
$$;
CREATE OR REPLACE FUNCTION app_tenant_by_wa_phone_id(p_phone_number_id text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT tenant_id FROM wa_accounts WHERE phone_number_id = p_phone_number_id AND deleted_at IS NULL
$$;
CREATE OR REPLACE FUNCTION app_tenant_by_manage_token(p_hash text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT tenant_id FROM appointments WHERE manage_token_hash = p_hash AND deleted_at IS NULL
$$;
CREATE INDEX appointments_manage_token_idx ON appointments (manage_token_hash) WHERE manage_token_hash IS NOT NULL;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['app_tenant_by_slug(text)','app_tenant_by_host(text)','app_tenant_by_phone_number(text)',
                           'app_tenant_by_wa_phone_id(text)','app_tenant_by_manage_token(text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO app_admin', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO app_user, app_admin', f);
  END LOOP;
END $$;

-- memberships: a salon sees its members; a signed-in user also sees their own memberships in every salon.
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY membership_access ON memberships
  USING (tenant_id = app_current_tenant() OR user_id = app_current_user())
  WITH CHECK (tenant_id = app_current_tenant());

-- audit_logs: read within the salon; events with no salon (sign-in, password change) are visible to their own user.
-- INSERT ... RETURNING must also pass the read policy, so tenant-less events are written inside withUser().
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON audit_logs FOR SELECT
  USING (tenant_id = app_current_tenant() OR (tenant_id IS NULL AND user_id = app_current_user()));
CREATE POLICY audit_write ON audit_logs FOR INSERT
  WITH CHECK (tenant_id = app_current_tenant() OR (tenant_id IS NULL AND user_id = app_current_user()));

-- The tenants row itself: the application sees only its own salon. Creating tenants and "my salons" lists go through app_admin.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants USING (id = app_current_tenant()) WITH CHECK (id = app_current_tenant());

SELECT app_secure_all();
