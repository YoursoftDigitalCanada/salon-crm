-- Phase 14 code review (Dev B).
--
-- #7: a push subscription remembers the session (refresh-token family) that made it, so ending that session on the
-- server (sign out everywhere, password reset, revoking a device) also stops that device's pushes.
ALTER TABLE push_subscriptions ADD COLUMN session_id uuid;
CREATE INDEX push_subscriptions_session_id_idx ON push_subscriptions (session_id);

-- #10: someone re-activated in a salon re-joins General with a fresh start: their unread begins now, not from the day
-- they were disabled. (20261209000500_team_chat is not committed yet and could have been edited in place; a new
-- migration is used instead so databases that already applied it pick the change up.)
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
    ON CONFLICT (channel_id, user_id) DO UPDATE SET last_read_at = now();
  RETURN NULL;
END $$;
ALTER FUNCTION app_chat_join_general() OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_chat_join_general() FROM PUBLIC;

SELECT app_secure_all();
