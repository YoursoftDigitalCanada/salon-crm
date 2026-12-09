-- Phase 18F: Settings → Messaging rules (the main switch for automated client messages, SMS hours and limits, the
-- channels by day of the week). One JSON value per salon on tenant_settings, as loyalty: the table already has its
-- tenant_id and row-level security (app_secure_all), so nothing new to secure. {} means the defaults
-- (MESSAGING_RULES_DEFAULTS in packages/shared: nothing held).
ALTER TABLE "tenant_settings" ADD COLUMN "messaging_rules" JSONB NOT NULL DEFAULT '{}';
