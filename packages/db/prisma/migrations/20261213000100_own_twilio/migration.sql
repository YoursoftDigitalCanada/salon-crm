-- Phase 18A: a salon connects its own Twilio account for AI phone calls (channel_accounts, channel 'voice', encrypted
-- like the other channels: no new table). A number the owner adds from that account is marked here, so the voice
-- service checks its webhooks with the salon's Auth Token (and the worker places its calls with the salon's keys);
-- every number already there stays on the platform's account. phone_numbers already has tenant_id and its RLS policy.
ALTER TABLE "phone_numbers" ADD COLUMN "own_account" BOOLEAN NOT NULL DEFAULT false;
