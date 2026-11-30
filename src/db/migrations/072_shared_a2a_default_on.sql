-- New shared chats allow members' agents to message the shared agent by default.
-- The owner can still turn it off per chat. Existing chats keep their current setting.
ALTER TABLE shared_conversations ALTER COLUMN allow_agent_messages SET DEFAULT TRUE;
