-- Phase 10: a salon's own channel accounts (Settings → Channels; PLAN.md review log #40).
-- One account per channel per salon (a disconnected one is soft-deleted, so reconnecting makes a new row).
CREATE UNIQUE INDEX "channel_accounts_one_per_channel" ON "channel_accounts" ("tenant_id", "channel") WHERE "deleted_at" IS NULL;
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_status_check" CHECK ("status" IN ('connected', 'disconnected', 'error'));
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_connected_has_config" CHECK ("status" <> 'connected' OR "config_enc" IS NOT NULL);

SELECT app_secure_all();
