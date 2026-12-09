-- Phase 18 review: whose Twilio account a call is on, kept on the call itself. Until now it was read from the call's
-- number (phone_numbers.own_account), but removing one of the salon's own numbers deletes its row and sets
-- calls.phone_number_id to NULL, so a call still going on that number fell back to the platform's account: its
-- callbacks were checked with the wrong Auth Token (refused), and the worker's sweep read it back from the wrong account.
-- Set when the call is made (an incoming call to an own number, the dialler's and the test call's outbound calls) and
-- never changed. The calls already there take their number's.
ALTER TABLE "calls" ADD COLUMN "own_account" BOOLEAN NOT NULL DEFAULT false;
UPDATE "calls" c SET "own_account" = true FROM "phone_numbers" p WHERE p."id" = c."phone_number_id" AND p."own_account";

-- calls already has its tenant_id and row-level security; the grants are re-applied for the new column.
SELECT app_secure_all();
