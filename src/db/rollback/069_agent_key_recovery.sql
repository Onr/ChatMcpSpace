-- Apply only after restoring code without migration 069. Pending requests and sealed
-- envelopes are disposable. Identity pins are lost: each agent's runner publishes its
-- pin again (only while its key opens owner messages) once the table is back; until then
-- owner browsers send nothing to it. A blocked runner opens a new request then too.
BEGIN;
DROP TABLE IF EXISTS agent_key_recovery_requests;
DROP TABLE IF EXISTS agent_identity_pins;
DELETE FROM migrations WHERE migration_name='069_agent_key_recovery.sql';
COMMIT;
