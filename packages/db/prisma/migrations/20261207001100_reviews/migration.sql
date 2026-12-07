-- Reviews (PLAN.md §D "Post-visit review request + rating collection", §7 POST /public/:slug/reviews, §11 feedback):
-- one review per visit, the salon's reply with its time, the salon's Google review link and whether and when to ask.
ALTER TABLE "appointments" ADD COLUMN "review_requested_at" TIMESTAMPTZ(3);

ALTER TABLE "reviews" ADD COLUMN "replied_at" TIMESTAMPTZ(3);

ALTER TABLE "booking_settings" ADD COLUMN "google_review_url" TEXT,
ADD COLUMN "review_request_delay_h" INTEGER NOT NULL DEFAULT 2,
ADD COLUMN "review_requests" BOOLEAN NOT NULL DEFAULT true;

-- A visit is reviewed once (two taps at once can't make two).
CREATE UNIQUE INDEX "reviews_one_per_appointment" ON "reviews"("tenant_id", "appointment_id")
  WHERE "appointment_id" IS NOT NULL AND "deleted_at" IS NULL;
ALTER TABLE "booking_settings" ADD CONSTRAINT "booking_settings_review_delay_range" CHECK ("review_request_delay_h" BETWEEN 0 AND 168);
ALTER TABLE "booking_settings" ADD CONSTRAINT "booking_settings_google_review_url_https" CHECK ("google_review_url" IS NULL OR "google_review_url" ~ '^https://');
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_comment_length" CHECK ("comment" IS NULL OR length("comment") <= 2000);
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_reply_length" CHECK ("replied_text" IS NULL OR length("replied_text") <= 2000);

SELECT app_secure_all();
