-- Phase 11 (PLAN.md review log #60): the WhatsApp booking Flow's endpoint key. Meta's Flows encrypt what the client's
-- app sends to our endpoint with the number's business public key; the matching private key is kept here, encrypted
-- like the access token (one key pair per number, as Meta asks of Solution Partners).
ALTER TABLE "wa_accounts" ADD COLUMN "flow_key_enc" TEXT;

-- A client who ticks "send me updates on WhatsApp" in the booking Flow (review log #60): recorded as such.
ALTER TABLE "marketing_consents" DROP CONSTRAINT marketing_consents_source_ck;
ALTER TABLE "marketing_consents" ADD CONSTRAINT marketing_consents_source_ck CHECK (source IN ('staff', 'booking_page', 'import', 'unsubscribe_link', 'system', 'keyword', 'whatsapp_flow'));
