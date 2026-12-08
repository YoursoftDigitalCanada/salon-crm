-- Phase 14 (PLAN.md §2K "Command palette (⌘K): search clients/appointments/products"): GET /search ranks an exact
-- phone first, then a name that starts with the words, then trigram similarity. Clients have their name and phone
-- trigram indexes (20261207000200_security); leads, tasks and products get theirs here. Appointments are found
-- through their client (and their booking reference, an exact match).
CREATE INDEX IF NOT EXISTS leads_name_trgm    ON leads    USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS leads_phone_trgm   ON leads    USING gin (phone_e164 gin_trgm_ops);
CREATE INDEX IF NOT EXISTS tasks_title_trgm   ON tasks    USING gin (title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS products_name_trgm ON products USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS clients_email_trgm ON clients  USING gin ((email::text) gin_trgm_ops);
