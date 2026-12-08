-- Phase 17 (code review item 5, CASL s.11): a STOP from an address that isn't a client yet is kept per salon, channel
-- and address, and applied when a client is created or updated with that address, or a conversation is linked to one.
-- START (or RECOMMENCER) removes it.
CREATE TABLE "channel_opt_outs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "channel" "Channel" NOT NULL,
    "address" TEXT NOT NULL,
    "words" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_opt_outs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "channel_opt_outs_tenant_id_idx" ON "channel_opt_outs"("tenant_id");
CREATE UNIQUE INDEX "channel_opt_outs_tenant_id_id_key" ON "channel_opt_outs"("tenant_id", "id");
CREATE UNIQUE INDEX "channel_opt_outs_tenant_id_channel_address_key" ON "channel_opt_outs"("tenant_id", "channel", "address");


-- A client made with, or given, an address that sent STOP takes that STOP, however the row is written (the desk, the
-- booking page, the WhatsApp Flow or AI, an import, a household member): the same as STOP from a client (inbox.service
-- keyword()): no marketing anywhere and no WhatsApp, and marketing_unsubscribed_at set, recorded as the keyword's.
CREATE OR REPLACE FUNCTION app_apply_channel_opt_out() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_words text;
BEGIN
  SELECT o.words INTO v_words FROM channel_opt_outs o
   WHERE o.tenant_id = NEW.tenant_id
     AND (   (o.channel IN ('whatsapp', 'sms') AND NEW.phone_e164 IS NOT NULL AND o.address = NEW.phone_e164
              AND (TG_OP = 'INSERT' OR NEW.phone_e164 IS DISTINCT FROM OLD.phone_e164))
          OR (o.channel = 'telegram' AND NEW.telegram_chat_id IS NOT NULL AND o.address = NEW.telegram_chat_id
              AND (TG_OP = 'INSERT' OR NEW.telegram_chat_id IS DISTINCT FROM OLD.telegram_chat_id))
          OR (o.channel = 'viber' AND NEW.viber_user_id IS NOT NULL AND o.address = NEW.viber_user_id
              AND (TG_OP = 'INSERT' OR NEW.viber_user_id IS DISTINCT FROM OLD.viber_user_id)))
   ORDER BY o.created_at DESC LIMIT 1;
  IF FOUND THEN
    PERFORM set_config('app.consent_source', 'keyword', true), set_config('app.consent_wording', coalesce(v_words, 'STOP'), true);
    NEW.opt_in_marketing := false;
    NEW.opt_in_email := false;
    NEW.opt_in_sms := false;
    NEW.opt_in_whatsapp := false;
    NEW.marketing_unsubscribed_at := coalesce(NEW.marketing_unsubscribed_at, now());
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_clients_channel_opt_out BEFORE INSERT OR UPDATE OF phone_e164, telegram_chat_id, viber_user_id ON clients
  FOR EACH ROW EXECUTE FUNCTION app_apply_channel_opt_out();

-- The consent record (20261208000200) fired only when an UPDATE named an opt_in_* column; a change made by the trigger
-- above (an UPDATE of the phone alone) wasn't recorded. Now: on any UPDATE whose final row changes a flag.
DROP TRIGGER trg_clients_marketing_consent ON clients;
CREATE TRIGGER trg_clients_marketing_consent AFTER INSERT ON clients
  FOR EACH ROW EXECUTE FUNCTION app_record_marketing_consent();
CREATE TRIGGER trg_clients_marketing_consent_update AFTER UPDATE ON clients
  FOR EACH ROW
  WHEN (OLD.opt_in_marketing IS DISTINCT FROM NEW.opt_in_marketing OR OLD.opt_in_email IS DISTINCT FROM NEW.opt_in_email
     OR OLD.opt_in_sms IS DISTINCT FROM NEW.opt_in_sms OR OLD.opt_in_whatsapp IS DISTINCT FROM NEW.opt_in_whatsapp)
  EXECUTE FUNCTION app_record_marketing_consent();

SELECT app_secure_all();
