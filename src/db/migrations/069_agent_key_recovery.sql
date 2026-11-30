-- Browser-to-runner recovery of an agent's account message key.
-- One active request per agent. The server only ever stores the runner's
-- request metadata and an envelope that only the agent's registered shared
-- identity can open; it never sees a password or a plaintext key.
CREATE TABLE IF NOT EXISTS agent_key_recovery_requests (
  agent_id UUID PRIMARY KEY REFERENCES agents(agent_id) ON DELETE CASCADE,
  request_id UUID NOT NULL UNIQUE,
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  runtime_id UUID NOT NULL,
  message_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','rejected','applied')),
  reason TEXT,
  wrapped_key TEXT,
  envelope JSONB,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMP NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_key_recovery_user ON agent_key_recovery_requests(user_id);

-- Continuity pin for each agent's shared identity, published by the agent's
-- own runner after its message key opened owner-written ciphertext. It is
-- AES-GCM ciphertext under a key derived from the account message key, so the
-- server can store, return or drop it but cannot forge one for a substituted
-- agent public key. Owner browsers only read pins; with no readable matching
-- pin they send nothing.
CREATE TABLE IF NOT EXISTS agent_identity_pins (
  agent_id UUID PRIMARY KEY REFERENCES agents(agent_id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  pin JSONB NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS agent_identity_pins_user ON agent_identity_pins(user_id);
