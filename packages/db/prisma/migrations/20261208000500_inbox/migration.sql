-- Phase 10: the two-way Inbox (PLAN.md §2J "Inbox: unified two-way client conversations … assign/close/snooze, quick
-- replies", §2K "STOP keyword opt-out"; review log #49). One conversation per salon, channel and the client's address
-- there (a phone number, a Telegram chat, a Viber user); a message the provider sends twice is kept once.
ALTER TABLE "conversations" ADD COLUMN "contact_name" TEXT;
ALTER TABLE "conversations" ADD COLUMN "snoozed_until" TIMESTAMPTZ(3);
CREATE UNIQUE INDEX "conversations_one_per_address" ON "conversations"("tenant_id", "channel", "external_id") WHERE external_id IS NOT NULL AND deleted_at IS NULL;
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_snooze_check" CHECK (status <> 'snoozed' OR snoozed_until IS NOT NULL);
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_unread_check" CHECK (unread_count >= 0);

CREATE UNIQUE INDEX "messages_once_per_provider_id" ON "messages"("conversation_id", "direction", "provider_message_id") WHERE provider_message_id IS NOT NULL AND provider_message_id <> '';
ALTER TABLE "messages" ADD CONSTRAINT "messages_body_check" CHECK (body IS NULL OR length(body) <= 4096);

CREATE TABLE "quick_replies" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "quick_replies_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "quick_replies_tenant_id_idx" ON "quick_replies"("tenant_id");
CREATE UNIQUE INDEX "quick_replies_tenant_id_id_key" ON "quick_replies"("tenant_id", "id");
ALTER TABLE "quick_replies" ADD CONSTRAINT "quick_replies_title_check" CHECK (length(btrim(title)) BETWEEN 1 AND 60);
ALTER TABLE "quick_replies" ADD CONSTRAINT "quick_replies_body_check" CHECK (length(btrim(body)) BETWEEN 1 AND 1000);

-- A client's "STOP" or "START" sent by text, Telegram or Viber is a consent change of its own.
ALTER TABLE "marketing_consents" DROP CONSTRAINT marketing_consents_source_ck;
ALTER TABLE "marketing_consents" ADD CONSTRAINT marketing_consents_source_ck CHECK (source IN ('staff', 'booking_page', 'import', 'unsubscribe_link', 'system', 'keyword'));

-- Snoozed conversations whose time has come, across salons: ids only (they open again).
CREATE OR REPLACE FUNCTION app_conversations_wake(p_now timestamptz, p_limit int) RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.tenant_id, c.id FROM conversations c
   WHERE c.status = 'snoozed' AND c.snoozed_until <= p_now AND c.deleted_at IS NULL
   ORDER BY c.snoozed_until LIMIT LEAST(GREATEST(p_limit, 0), 1000)
$$;
ALTER FUNCTION app_conversations_wake(timestamptz, int) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_conversations_wake(timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_conversations_wake(timestamptz, int) TO app_user, app_admin;

SELECT app_secure_all();
