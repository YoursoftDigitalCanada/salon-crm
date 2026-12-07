-- Phase 10: CASL consent (PLAN.md §2I "Opt-in flags per channel … unsubscribe links", review log #44).
-- Every change to a client's marketing opt-ins is kept (who, how, when, and the words they agreed to when known), and
-- an unsubscribe is dated: it ends implied consent too.

ALTER TABLE "clients" ADD COLUMN "marketing_unsubscribed_at" TIMESTAMPTZ(3);

CREATE TABLE "marketing_consents" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "client_id" UUID NOT NULL,
    "channel" TEXT NOT NULL,
    "granted" BOOLEAN NOT NULL,
    "source" TEXT NOT NULL,
    "wording" TEXT,
    "by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "marketing_consents_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "marketing_consents_tenant_id_idx" ON "marketing_consents"("tenant_id");
CREATE UNIQUE INDEX "marketing_consents_tenant_id_id_key" ON "marketing_consents"("tenant_id", "id");
CREATE INDEX "marketing_consents_tenant_id_client_id_created_at_idx" ON "marketing_consents"("tenant_id", "client_id", "created_at");
ALTER TABLE "marketing_consents" ADD CONSTRAINT "marketing_consents_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "marketing_consents" ADD CONSTRAINT marketing_consents_channel_ck CHECK (channel IN ('marketing', 'email', 'sms', 'whatsapp'));
ALTER TABLE "marketing_consents" ADD CONSTRAINT marketing_consents_source_ck CHECK (source IN ('staff', 'booking_page', 'import', 'unsubscribe_link', 'system'));

-- Whatever changes the flags (the desk, the booking page, an import, a bulk opt-out, the unsubscribe link), the change
-- is written here. The caller may say how (app.consent_source) and with what words (app.consent_wording); otherwise
-- it's "staff" when someone is signed in, else "system".
CREATE OR REPLACE FUNCTION app_record_marketing_consent() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_user uuid := nullif(current_setting('app.user_id', true), '')::uuid;
  v_source text := coalesce(nullif(current_setting('app.consent_source', true), ''), CASE WHEN v_user IS NULL THEN 'system' ELSE 'staff' END);
  v_wording text := nullif(current_setting('app.consent_wording', true), '');
  v_old boolean[] := CASE WHEN TG_OP = 'INSERT' THEN ARRAY[false, false, false, false]
                          ELSE ARRAY[OLD.opt_in_marketing, OLD.opt_in_email, OLD.opt_in_sms, OLD.opt_in_whatsapp] END;
  v_new boolean[] := ARRAY[NEW.opt_in_marketing, NEW.opt_in_email, NEW.opt_in_sms, NEW.opt_in_whatsapp];
  v_names text[] := ARRAY['marketing', 'email', 'sms', 'whatsapp'];
BEGIN
  FOR i IN 1..4 LOOP
    IF v_new[i] IS DISTINCT FROM v_old[i] THEN
      INSERT INTO marketing_consents (tenant_id, client_id, channel, granted, source, wording, by_user_id)
      VALUES (NEW.tenant_id, NEW.id, v_names[i], v_new[i], v_source, CASE WHEN v_new[i] THEN v_wording END, v_user);
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_clients_marketing_consent AFTER INSERT OR UPDATE OF opt_in_marketing, opt_in_email, opt_in_sms, opt_in_whatsapp ON clients
  FOR EACH ROW EXECUTE FUNCTION app_record_marketing_consent();

SELECT app_secure_all();
