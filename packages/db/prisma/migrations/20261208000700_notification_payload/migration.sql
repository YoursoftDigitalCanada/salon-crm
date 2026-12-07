-- Phase 11 (PLAN.md review log #56): what a WhatsApp message needs besides its text. A template message keeps the
-- approved template's name, language, the value for each slot and its reply buttons' payloads; a free-form reply has
-- none. Other channels leave it empty.
ALTER TABLE "notification_log" ADD COLUMN "payload" JSONB;
