-- Phase 10: message templates per event, channel and language (PLAN.md review log #42).
-- A salon's own text replaces the default for one event, channel and language: one at a time (resetting soft-deletes it).
CREATE UNIQUE INDEX "message_templates_one_per_kind" ON "message_templates" ("tenant_id", "event", "channel", "locale") WHERE "deleted_at" IS NULL;
ALTER TABLE "message_templates" ADD CONSTRAINT "message_templates_body_check" CHECK (length(btrim("body")) BETWEEN 1 AND 1600);
ALTER TABLE "message_templates" ADD CONSTRAINT "message_templates_subject_check" CHECK ("subject" IS NULL OR length("subject") <= 200);
ALTER TABLE "message_templates" ADD CONSTRAINT "message_templates_locale_check" CHECK ("locale" IN ('en', 'fr', 'es', 'pt', 'it', 'hi'));

SELECT app_secure_all();
