-- Phase 18B: a salon's own email sender (channel_accounts with channel 'email'; its keys in config_enc, encrypted).
-- When it fails (wrong password, server down) the account stays, marked 'error' with the reason (never its keys), so
-- Settings → Channels can show it; the next good send or test email puts it back to 'connected'. The table already has
-- row-level security by tenant_id and the 'error' status (20261207003100_channel_accounts).
ALTER TABLE "channel_accounts" ADD COLUMN "last_error" TEXT;
ALTER TABLE "channel_accounts" ADD COLUMN "last_error_at" TIMESTAMPTZ(3);
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_last_error_len" CHECK (char_length("last_error") <= 500);

-- The platform role's column-level read of channel_accounts (never config_enc) takes the new columns.
SELECT app_secure_all();
