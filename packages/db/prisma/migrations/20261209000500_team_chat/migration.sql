-- Phase 14 (PLAN.md §2J "Messages: internal team chat, channels + DMs", §5.9 chat_*, §2K "Notifications bell (in-app)
-- + web push"): the salon-wide General channel, one DM per pair of people, chat notifications at most once per
-- channel every 5 minutes per person, and what a browser told us when it subscribed to push.

-- A channel's key: 'general' (one per salon) or 'dm:<userA>:<userB>' (the two ids sorted, so a pair has one DM even when
-- both open it at once: the unique index makes the second insert fail and the API reads the first).
ALTER TABLE "chat_channels" ADD COLUMN "key" TEXT;
CREATE UNIQUE INDEX "chat_channels_tenant_id_key_key" ON "chat_channels"("tenant_id", "key");
ALTER TABLE "chat_channels" ADD CONSTRAINT "chat_channels_key_check"
  CHECK ("key" IS NULL OR "key" = 'general' OR "key" ~ '^dm:[0-9a-f-]{36}:[0-9a-f-]{36}$');
ALTER TABLE "chat_channels" ADD CONSTRAINT "chat_channels_dm_key_check"
  CHECK (("kind" = 'dm') = ("key" IS NOT NULL AND "key" LIKE 'dm:%'));

ALTER TABLE "chat_members" ADD COLUMN "notified_at" TIMESTAMPTZ(3);

-- Paging a channel newest first: (created_at, id) is the cursor, so equal timestamps still page in a stable order.
CREATE INDEX "chat_messages_channel_id_created_at_id_idx" ON "chat_messages"("channel_id", "created_at", "id");

ALTER TABLE "push_subscriptions" ADD COLUMN "user_agent" TEXT;
ALTER TABLE "push_subscriptions" ADD COLUMN "expires_at" TIMESTAMPTZ(3);
CREATE INDEX "push_subscriptions_user_id_idx" ON "push_subscriptions"("user_id");
-- Only https push services (lead decision, Phase 14; RFC 8030 push resources are https URLs).
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_endpoint_check" CHECK ("endpoint" LIKE 'https://%');

-- Every active member is in their salon's General channel: on joining (an invitation accepted, a new salon's owner)
-- and on coming back (a disabled member enabled again). Whatever code path changes a membership, the database does it.
-- Runs as app_admin (BYPASSRLS): a salon's first membership is written before any tenant is set on the transaction.
-- Someone joining starts with nothing unread (last_read_at = now()).
CREATE OR REPLACE FUNCTION app_chat_join_general() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE ch uuid;
BEGIN
  IF NEW.status::text <> 'active' THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status::text = 'active' THEN RETURN NULL; END IF;
  INSERT INTO chat_channels (tenant_id, name, kind, key) VALUES (NEW.tenant_id, 'General', 'channel', 'general')
    ON CONFLICT (tenant_id, key) DO NOTHING;
  SELECT id INTO ch FROM chat_channels WHERE tenant_id = NEW.tenant_id AND key = 'general';
  INSERT INTO chat_members (tenant_id, channel_id, user_id, last_read_at) VALUES (NEW.tenant_id, ch, NEW.user_id, now())
    ON CONFLICT (channel_id, user_id) DO NOTHING;
  RETURN NULL;
END $$;
ALTER FUNCTION app_chat_join_general() OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_chat_join_general() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_memberships_chat_general ON memberships;
CREATE TRIGGER trg_memberships_chat_general AFTER INSERT OR UPDATE OF status ON memberships
  FOR EACH ROW EXECUTE FUNCTION app_chat_join_general();

-- Salons that exist already: their General channel, with every active member in it.
INSERT INTO chat_channels (tenant_id, name, kind, key)
  SELECT DISTINCT m.tenant_id, 'General', 'channel'::"ChatChannelKind", 'general' FROM memberships m WHERE m.status = 'active'
  ON CONFLICT (tenant_id, key) DO NOTHING;
INSERT INTO chat_members (tenant_id, channel_id, user_id, last_read_at)
  SELECT m.tenant_id, c.id, m.user_id, now() FROM memberships m
    JOIN chat_channels c ON c.tenant_id = m.tenant_id AND c.key = 'general'
   WHERE m.status = 'active'
  ON CONFLICT (channel_id, user_id) DO NOTHING;

SELECT app_secure_all();
