-- Owners choose whether people who join a shared conversation can read the
-- messages sent before they joined. Existing conversations keep showing
-- earlier history, so nothing changes until the owner turns it off.
ALTER TABLE shared_conversations
  ADD COLUMN IF NOT EXISTS share_history BOOLEAN NOT NULL DEFAULT TRUE;

-- The last message sequence that existed when each person joined. NULL means
-- "joined before this setting existed": those people keep the full history.
-- The setting is enforced by the server; earlier key versions may still be
-- wrapped for a member, but their ciphertext is never served below this floor.
ALTER TABLE shared_members
  ADD COLUMN IF NOT EXISTS history_from_seq BIGINT;
ALTER TABLE IF EXISTS shared_guest_members
  ADD COLUMN IF NOT EXISTS history_from_seq BIGINT;
