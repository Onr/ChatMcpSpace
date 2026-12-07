-- Interrupt and send: the owner can stop the turn an agent is working on so
-- the next queued message runs. The request names the message whose turn is
-- in progress; the runner aborts only that turn, and acknowledging that
-- message clears the request, so a leftover request never stops a later turn.
-- interrupt_supported_at is refreshed by heartbeats from runners that can
-- interrupt a turn; the dashboard offers the option only to those agents.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS interrupt_message_id UUID DEFAULT NULL;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS interrupt_requested_at TIMESTAMP DEFAULT NULL;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS interrupt_supported_at TIMESTAMP DEFAULT NULL;
