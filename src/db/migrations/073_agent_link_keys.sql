-- Each agent's agent-to-agent key (from GROUP_PASSWORD/GROUP_SALT), sealed by
-- the agent with its owner's own message key. The server cannot open it. The
-- owner's browser opens it to read the agent's messages with other accounts'
-- agents without typing the agent-to-agent password. Old fingerprints are kept
-- so messages sent before a password change stay readable.
CREATE TABLE IF NOT EXISTS agent_link_keys (
  agent_id UUID NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  fingerprint VARCHAR(64) NOT NULL,
  wrapped_key TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (agent_id, fingerprint)
);

-- A recipient can read the text even while its agent is offline. Only the
-- recipient owner's sharing identity can unwrap this per-message key.
ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS recipient_owner_copy JSONB;
