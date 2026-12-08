-- Phase 11 (PLAN.md review log #62): AI replies on WhatsApp. The salon turns the bot on per number (off until then),
-- and the Inbox marks what the bot wrote so the team can tell it from their own replies. Whether the bot is paused in
-- a chat (handed to a person) is wa_sessions.bot_paused_until, which the schema already has.
ALTER TABLE "wa_accounts" ADD COLUMN "ai_replies" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "messages" ADD COLUMN "bot" BOOLEAN NOT NULL DEFAULT false;
