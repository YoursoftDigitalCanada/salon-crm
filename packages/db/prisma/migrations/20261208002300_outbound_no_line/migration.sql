-- Phase 13 review item 3: a call with no Twilio number and live AI agent to call from waits an hour at a time instead of
-- being skipped, and is skipped only 24 hours after it was first due without one. This is when that wait began.
ALTER TABLE "outbound_calls" ADD COLUMN "no_line_since" TIMESTAMPTZ(3);
