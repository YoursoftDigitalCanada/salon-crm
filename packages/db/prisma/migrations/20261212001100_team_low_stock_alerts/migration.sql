-- Phase 17 (PLAN.md §13 acceptance #8, review log #37 "Telegram and WhatsApp are MOCKED"): low-stock alerts reach the
-- owners and managers on Telegram and on the WhatsApp team bot, besides the bell, email and push.
-- Telegram: a team member's own chat with the salon's Telegram bot, linked only by a one-time code opened as the bot's
-- start link (Pronto's owner-chat link: never a bare /start). WhatsApp: the team bot's existing link, with its own switch.
ALTER TABLE "team_whatsapp" ADD COLUMN "low_stock" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "team_telegram" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "membership_id" UUID NOT NULL,
    "chat_id" TEXT,
    "linked_at" TIMESTAMPTZ(3),
    "code_hash" TEXT,
    "code_expires_at" TIMESTAMPTZ(3),
    "low_stock" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "team_telegram_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "team_telegram_tenant_id_idx" ON "team_telegram"("tenant_id");
CREATE UNIQUE INDEX "team_telegram_tenant_id_id_key" ON "team_telegram"("tenant_id", "id");
CREATE UNIQUE INDEX "team_telegram_membership_id_key" ON "team_telegram"("membership_id");
-- One team member per chat in a salon.
CREATE UNIQUE INDEX "team_telegram_tenant_id_chat_id_key" ON "team_telegram"("tenant_id", "chat_id");
CREATE UNIQUE INDEX "team_telegram_code_hash_key" ON "team_telegram"("code_hash");
ALTER TABLE "team_telegram" ADD CONSTRAINT "team_telegram_membership_id_fkey" FOREIGN KEY ("membership_id") REFERENCES "memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "team_telegram" ADD CONSTRAINT "team_telegram_linked_check" CHECK ((chat_id IS NULL) = (linked_at IS NULL));

SELECT app_secure_all();
