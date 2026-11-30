-- Guest links can carry a second secret in the URL fragment that the server
-- never receives. The owner's browser seals each conversation key version with
-- it, so someone holding the full link (and password, when set) can join
-- without the owner being online. The server stores only ciphertext.
ALTER TABLE guest_shares
  ADD COLUMN IF NOT EXISTS auto_admit BOOLEAN NOT NULL DEFAULT FALSE;

-- The full link, encrypted in the owner's browser with their account key, so
-- the owner can copy the same link again later. Never readable by the server.
ALTER TABLE guest_shares
  ADD COLUMN IF NOT EXISTS link_vault JSONB;

CREATE TABLE IF NOT EXISTS guest_share_sealed_keys (
  share_id UUID NOT NULL REFERENCES guest_shares(share_id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES shared_conversations(id) ON DELETE CASCADE,
  key_version INTEGER NOT NULL CHECK (key_version > 0),
  sealed_key JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (share_id, conversation_id, key_version)
);
