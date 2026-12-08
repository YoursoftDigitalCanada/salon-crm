-- WhatsApp coexistence (Phase 11, PLAN.md §2N "coexistence onboarding"; review log #73): a salon that already uses the
-- WhatsApp Business app connects the same number and keeps using the app. Meta copies the app's contacts and up to 180
-- days of chats once, when asked within 24 hours of connecting (POST /<number>/smb_app_data, once per kind): what was
-- asked and how far the copy got is kept per account. When the salon disconnects in the app, Meta says why
-- (account_update PARTNER_REMOVED, disconnection_info.reason): kept on the account it ended.
ALTER TABLE "wa_accounts" ADD COLUMN "app_sync" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "wa_accounts" ADD COLUMN "disconnect_reason" TEXT;

SELECT app_secure_all();
