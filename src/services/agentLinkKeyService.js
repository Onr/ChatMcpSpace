const crypto = require('crypto');
const { query } = require('../db/connection');

const FINGERPRINT = /^[0-9a-f]{16,64}$/;
const SEALED = /^[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}$/;

// Same ID the agent runners compute (external-agent-bridge linkKeyFingerprint).
function fingerprintOf(keyBytes) {
  return crypto.createHash('sha256').update('chatmcpspace.agent-link-key.v1:').update(keyBytes).digest('hex').slice(0, 32);
}

function validate(fingerprint, wrappedKey) {
  if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) return 'fingerprint must be 16-64 lowercase hex characters';
  if (typeof wrappedKey !== 'string' || wrappedKey.length > 512 || !SEALED.test(wrappedKey)) return 'wrappedKey must be iv:tag:ciphertext in base64';
  return null;
}

async function store(agentId, fingerprint, wrappedKey, run = query) {
  await run(`INSERT INTO agent_link_keys (agent_id, fingerprint, wrapped_key) VALUES ($1, $2, $3)
    ON CONFLICT (agent_id, fingerprint) DO UPDATE SET wrapped_key = EXCLUDED.wrapped_key, updated_at = NOW()`,
  [agentId, fingerprint, wrappedKey]);
}

// Only the account that owns the agent gets its sealed keys, never members
// of a chat the agent is shared into.
async function forOwner(userId, run = query) {
  const result = await run(`SELECT k.agent_id, k.fingerprint, k.wrapped_key FROM agent_link_keys k
    JOIN agents a ON a.agent_id = k.agent_id WHERE a.user_id = $1 ORDER BY k.updated_at DESC`, [userId]);
  return result.rows.map(row => ({ agentId: row.agent_id, fingerprint: row.fingerprint, wrappedKey: row.wrapped_key }));
}

module.exports = { fingerprintOf, validate, store, forOwner };
