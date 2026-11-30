'use strict';

// Browser-first recovery of an agent's account message key.
//
// A running shared runner that cannot decrypt the owner's messages opens one
// request. The owner's browser, where private chats are already unlocked,
// checks its own key against the account's ciphertext, then seals the key to
// the agent's registered shared identity (RSA-OAEP wrap of a one-time AES key
// plus AES-GCM bound to the agent and request). The server relays only that
// envelope. The runner adopts the key only after it decrypts the agent's own
// messages, and reports the result back so the browser can show it.
//
// The server never receives a password or plaintext key. The browser does not
// trust the agent public key the server returns: it seals only to a key named
// in an identity pin (agent_identity_pins) that it can open with the account
// message key. Only the agent's runner writes pins, and only after proving its
// own message key against the owner's ciphertext; ChatMCP never has that key,
// so it can drop or garble a pin but cannot forge one. No pin, no send: an
// unpinned agent fails closed to the terminal fallback. No terminal comparison
// is needed for a pinned agent.

const db = require('../db/connection');
const { SharedError, check } = require('./service');

const REQUEST_TTL_MS = 15 * 60 * 1000;
const RUNTIME_LIVE_MS = 120000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const ALREADY_PINNED = 'This agent already published an identity pin.';
const REJECT_REASONS = new Set(['mismatch', 'invalid', 'unverifiable']);

function uuid(value) {
  check(typeof value === 'string' && UUID.test(value), 400, 'Invalid identifier');
  return value;
}
function live(lastSeen) {
  return Boolean(lastSeen) && Date.now() - new Date(lastSeen).getTime() < RUNTIME_LIVE_MS;
}
// Expiry is judged by the database clock only. expires_at is TIMESTAMP
// (no time zone), so it is written as LOCALTIMESTAMP + TTL and every read
// selects `unexpired` (expires_at > LOCALTIMESTAMP): app and database clocks
// or time zones never have to agree.
const UNEXPIRED = 'expires_at > LOCALTIMESTAMP AS unexpired';
const TTL_SQL = `LOCALTIMESTAMP + INTERVAL '${REQUEST_TTL_MS / 1000} seconds'`;
function active(row) {
  return Boolean(row) && row.status !== 'applied' && row.unexpired === true;
}
function context(agentId, requestId) {
  return `chatmcp-account-key-recovery:v1:agent:${agentId}:request:${requestId}`;
}
function parseEnvelope(value) {
  if (!value) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function one(sql, params) {
  return (await db.query(sql, params)).rows[0];
}

// Erase the sealed key from every request past its TTL. No route returns or
// accepts an expired envelope, but the ciphertext should not stay in the
// database (or its backups) until the runner happens to open a new request.
// Status and reason are kept so the owner still sees what happened. The cutoff
// is the database clock, like every other expiry check here.
const CLEANUP_MS = 60 * 1000;
async function purgeExpired() {
  const result = await db.query(`UPDATE agent_key_recovery_requests SET wrapped_key=NULL, envelope=NULL, updated_at=NOW()
      WHERE expires_at <= LOCALTIMESTAMP AND (wrapped_key IS NOT NULL OR envelope IS NOT NULL)`, []);
  return result.rowCount || 0;
}
function expiredWithKey(row) {
  return Boolean(row) && (row.wrapped_key != null || row.envelope != null) && row.unexpired !== true;
}
function startCleanup(intervalMs = CLEANUP_MS) {
  const clean = () => purgeExpired().catch(() => { console.error('Expired agent key recovery envelopes could not be erased.'); });
  clean();
  const timer = setInterval(clean, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

// Every runner route runs inside one transaction that first locks the agent's
// shared_runtimes row FOR UPDATE (the same row, and the same first lock, as
// adoptRuntime, registerRuntime and the heartbeat) and checks the runtime
// while holding it. So no runner route can act for a runtime that a rotation
// replaced: a rotation in flight makes the route wait, then fail with 403 on
// the re-read row; a rotation that starts later waits until the route commits.
// Lock order is always shared_runtimes, then the agent's own key-recovery
// rows, so these routes cannot deadlock with each other or with rotation.
async function withCurrentRuntime(agentId, runtimeId, work) {
  const c = await db.getClient();
  try {
    await c.query('BEGIN');
    const runtime = (await c.query('SELECT runtime_id FROM shared_runtimes WHERE agent_id=$1 FOR UPDATE', [agentId])).rows[0];
    check(runtime && runtime.runtime_id === runtimeId, 403, 'Current shared runtime credential is required');
    const result = await work(c);
    await c.query('COMMIT');
    return result;
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    c.release();
  }
}
const clientOne = async (c, sql, params) => (await c.query(sql, params)).rows[0];

// Runner: open (or resume after a restart) the agent's single request.
async function openRequest(agentId, runtimeId, body = {}) {
  uuid(agentId);
  uuid(runtimeId);
  const messageId = body.messageId == null ? null : String(body.messageId).slice(0, 120);
  return withCurrentRuntime(agentId, runtimeId, async c => {
    const existing = await clientOne(c, `SELECT *, ${UNEXPIRED} FROM agent_key_recovery_requests WHERE agent_id=$1 FOR UPDATE`, [agentId]);
    if (active(existing) && existing.runtime_id === runtimeId) return present(existing, true);
    const owner = await clientOne(c, 'SELECT user_id FROM agents WHERE agent_id=$1', [agentId]);
    check(owner, 404, 'Agent identity unavailable');
    const requestId = require('crypto').randomUUID();
    await c.query(`INSERT INTO agent_key_recovery_requests
        (agent_id,request_id,user_id,runtime_id,message_id,status,reason,wrapped_key,envelope,created_at,updated_at,expires_at)
      VALUES ($1,$2,$3,$4,$5,'pending',NULL,NULL,NULL,NOW(),NOW(),${TTL_SQL})
      ON CONFLICT (agent_id) DO UPDATE SET request_id=EXCLUDED.request_id, user_id=EXCLUDED.user_id,
        runtime_id=EXCLUDED.runtime_id, message_id=EXCLUDED.message_id, status='pending', reason=NULL,
        wrapped_key=NULL, envelope=NULL, created_at=NOW(), updated_at=NOW(), expires_at=EXCLUDED.expires_at`,
    [agentId, requestId, owner.user_id, runtimeId, messageId]);
    return present(await clientOne(c, `SELECT *, ${UNEXPIRED} FROM agent_key_recovery_requests WHERE agent_id=$1`, [agentId]), true);
  });
}

function present(row, forRunner) {
  const request = {
    requestId: row.request_id,
    status: row.status,
    reason: row.reason || null,
    expiresAt: new Date(row.expires_at).toISOString()
  };
  if (forRunner && row.status === 'delivered') {
    request.wrappedKey = row.wrapped_key;
    request.envelope = parseEnvelope(row.envelope);
  }
  return { request };
}

// Runner: poll for the browser's envelope. The envelope is read while the
// runtime lock is held, so a runtime that was rotated away never receives it.
async function runnerRequest(agentId, runtimeId) {
  uuid(agentId);
  uuid(runtimeId);
  let purge = false;
  const out = await withCurrentRuntime(agentId, runtimeId, async c => {
    const row = await clientOne(c, `SELECT *, ${UNEXPIRED} FROM agent_key_recovery_requests WHERE agent_id=$1`, [agentId]);
    purge = expiredWithKey(row);
    if (!active(row) || row.runtime_id !== runtimeId) return { request: null };
    return present(row, true);
  });
  // The sweep touches other agents' rows, so it runs after this agent's locks are released.
  if (purge) await purgeExpired();
  return out;
}

// Runner: report whether the delivered key decrypted the agent's messages.
// The envelope is erased either way.
async function runnerResult(agentId, runtimeId, requestId, body = {}) {
  uuid(agentId);
  uuid(runtimeId);
  uuid(requestId);
  const status = body.status;
  check(status === 'applied' || status === 'rejected', 400, 'status must be applied or rejected');
  const reason = status === 'rejected' ? (REJECT_REASONS.has(body.reason) ? body.reason : 'invalid') : null;
  // Serialized against runtime rotation by withCurrentRuntime; the request
  // row is locked after the runtime row, then conditionally updated.
  await withCurrentRuntime(agentId, runtimeId, async c => {
    const row = await clientOne(c, 'SELECT * FROM agent_key_recovery_requests WHERE agent_id=$1 AND request_id=$2 FOR UPDATE', [agentId, requestId]);
    check(row && row.runtime_id === runtimeId, 404, 'Key recovery request not found');
    check(row.status === 'delivered', 409, 'No key is waiting for this request');
    // Still conditional (and still re-checks shared_runtimes) as a second
    // guard where row locks are not enforced, such as the pg-mem test fixture.
    const saved = await c.query(`UPDATE agent_key_recovery_requests SET status=$3, reason=$4, wrapped_key=NULL, envelope=NULL,
        updated_at=NOW() WHERE agent_id=$1 AND request_id=$2 AND status='delivered' AND runtime_id=$5
        AND $5 IN (SELECT r.runtime_id FROM shared_runtimes r WHERE r.agent_id=$1)`,
    [agentId, requestId, status, reason, runtimeId]);
    check(saved.rowCount === 1, 409, 'This request changed before the result was saved');
  });
  return { ok: true, status, reason };
}

// Owner browser: requests for this account's agents only.
async function ownerRequests(userId) {
  uuid(userId);
  const rows = (await db.query(`SELECT k.*, k.${UNEXPIRED}, a.agent_name, r.runtime_id AS live_runtime_id, r.last_seen_at, si.public_key, p.pin
      FROM agent_key_recovery_requests k
      JOIN agents a ON a.agent_id=k.agent_id AND a.user_id=$1
      LEFT JOIN shared_runtimes r ON r.agent_id=k.agent_id
      LEFT JOIN shared_identities si ON si.principal=('agent:' || k.agent_id::text)
      LEFT JOIN agent_identity_pins p ON p.agent_id=k.agent_id AND p.user_id=$1
      WHERE k.user_id=$1 ORDER BY k.created_at DESC`, [userId])).rows;
  if (rows.some(expiredWithKey)) await purgeExpired();
  return {
    requests: rows.filter(row => row.unexpired === true).map(row => {
      const runtimeLive = live(row.last_seen_at) && row.live_runtime_id === row.runtime_id;
      return {
        ...present(row, false).request,
        agentId: row.agent_id,
        agentName: row.agent_name,
        runtimeLive,
        // Only offered while the same runner that asked is online.
        agentPublicKey: runtimeLive && row.public_key ? parseEnvelope(row.public_key) : null,
        identityPin: parseEnvelope(row.pin) || null,
        context: context(row.agent_id, row.request_id)
      };
    })
  };
}

// Owner browser: hand over the sealed key.
async function deliver(userId, requestId, body = {}) {
  uuid(userId);
  uuid(requestId);
  const wrappedKey = body.wrappedKey;
  const envelope = body.envelope;
  check(typeof wrappedKey === 'string' && wrappedKey.length >= 64 && wrappedKey.length <= 1100 && B64.test(wrappedKey), 400, 'Sealed key required');
  check(envelope && envelope.v === 1 && typeof envelope.iv === 'string' && /^[A-Za-z0-9+/]{16}$/.test(envelope.iv) &&
    typeof envelope.data === 'string' && envelope.data.length >= 24 && envelope.data.length <= 4000 && B64.test(envelope.data), 400, 'Encrypted key envelope required');
  const row = await one(`SELECT k.*, k.${UNEXPIRED}, r.runtime_id AS live_runtime_id, r.last_seen_at FROM agent_key_recovery_requests k
      JOIN agents a ON a.agent_id=k.agent_id AND a.user_id=$1
      LEFT JOIN shared_runtimes r ON r.agent_id=k.agent_id
      WHERE k.request_id=$2 AND k.user_id=$1`, [userId, requestId]);
  check(row, 404, 'Key recovery request not found');
  if (expiredWithKey(row)) await purgeExpired();
  check(row.unexpired === true, 410, 'This request expired. The agent asks again while it is running.');
  check(row.status !== 'applied', 409, 'This agent already accepted a key');
  check(row.status !== 'delivered', 409, 'A key is already waiting for the agent. Wait a few seconds for its answer.');
  check(live(row.last_seen_at) && row.live_runtime_id === row.runtime_id, 409, 'The agent is offline. Start it again, then send the key.');
  // Conditional write: if another browser delivered (or the runner answered,
  // or the request expired) between the read above and this write, nothing is
  // saved and this browser is told so instead of being shown a false "Key sent".
  const saved = await db.query(`UPDATE agent_key_recovery_requests SET status='delivered', reason=NULL, wrapped_key=$3, envelope=$4,
      updated_at=NOW() WHERE request_id=$1 AND user_id=$2 AND status=$5 AND runtime_id=$6 AND expires_at > LOCALTIMESTAMP`,
  [requestId, userId, wrappedKey, JSON.stringify({ v: 1, iv: envelope.iv, data: envelope.data }), row.status, row.runtime_id]);
  check(saved.rowCount === 1, 409, 'This request changed while the key was being sent. Reload and try again.');
  return { ok: true, status: 'delivered' };
}

// Owner browser: this account's agents that have a registered shared identity,
// with any pin the agent's runner published. Read-only: the browser checks
// pins and remembers trusted ones, so it notices if ChatMCP later drops one.
async function ownerIdentities(userId) {
  uuid(userId);
  const rows = (await db.query(`SELECT a.agent_id, a.agent_name, si.public_key, p.pin
      FROM agents a
      JOIN shared_identities si ON si.principal=('agent:' || a.agent_id::text)
      LEFT JOIN agent_identity_pins p ON p.agent_id=a.agent_id AND p.user_id=$1
      WHERE a.user_id=$1 ORDER BY a.agent_name`, [userId])).rows;
  return {
    identities: rows.map(row => ({
      agentId: row.agent_id,
      agentName: row.agent_name,
      publicKey: parseEnvelope(row.public_key),
      identityPin: parseEnvelope(row.pin) || null
    }))
  };
}

// Runner: read the pin for this agent, so the runner can tell whether it
// still needs to publish one. Same runtime lock as the write routes, so a
// rotated-away runtime is refused here too (the pin is sealed and the owner's
// browser can read it anyway, but no runner route treats a stale runtime as current).
async function runnerPin(agentId, runtimeId) {
  uuid(agentId);
  uuid(runtimeId);
  return withCurrentRuntime(agentId, runtimeId, async c => {
    const row = await clientOne(c, 'SELECT pin FROM agent_identity_pins WHERE agent_id=$1', [agentId]);
    return { pin: row ? parseEnvelope(row.pin) : null };
  });
}

// Runner: publish the identity pin. Only the runner writes pins, and only
// after it has proved its message key against the owner's own ciphertext.
// The pin is AES-GCM sealed under a key derived from that message key, which
// ChatMCP never has, so ChatMCP can store, drop or garble a pin but cannot
// make one the owner's browser accepts. Browsers never create pins.
// Replacing needs replace=true (the runner sends it only when the stored pin
// is unreadable to it or names another key).
async function runnerSavePin(agentId, runtimeId, body = {}) {
  uuid(agentId);
  uuid(runtimeId);
  const pin = body.pin;
  check(pin && pin.v === 1 && typeof pin.iv === 'string' && /^[A-Za-z0-9+/]{16}$/.test(pin.iv) &&
    typeof pin.data === 'string' && pin.data.length >= 24 && pin.data.length <= 2000 && B64.test(pin.data), 400, 'Identity pin required');
  const value = JSON.stringify({ v: 1, iv: pin.iv, data: pin.data });
  // Under the runtime lock: a runtime that was rotated away cannot rewrite the
  // pin the owner's browser trusts. Pin writes for one agent also queue behind
  // each other on that lock, so a concurrent first publish now sees the pin.
  try {
    return await withCurrentRuntime(agentId, runtimeId, async c => {
      const owner = await clientOne(c, `SELECT a.user_id FROM agents a
        JOIN shared_identities si ON si.principal=('agent:' || a.agent_id::text)
        WHERE a.agent_id=$1`, [agentId]);
      check(owner, 404, 'Agent identity unavailable');
      const existing = await clientOne(c, 'SELECT agent_id FROM agent_identity_pins WHERE agent_id=$1 FOR UPDATE', [agentId]);
      if (existing) {
        check(body.replace === true, 409, ALREADY_PINNED);
        const updated = await c.query('UPDATE agent_identity_pins SET pin=$3, user_id=$2, updated_at=NOW() WHERE agent_id=$1', [agentId, owner.user_id, value]);
        check(updated.rowCount === 1, 409, 'This agent\'s pin changed while saving. Try again.');
        return { ok: true, replaced: true };
      }
      await c.query('INSERT INTO agent_identity_pins(agent_id,user_id,pin,created_at,updated_at) VALUES($1,$2,$3,NOW(),NOW())', [agentId, owner.user_id, value]);
      return { ok: true, replaced: false };
    });
  } catch (err) {
    // Kept as a backstop (the transaction has been rolled back by now): a
    // duplicate first publish gets the same 409 as a later one, not a 500.
    check(err.code !== '23505', 409, ALREADY_PINNED);
    throw err;
  }
}

module.exports = { purgeExpired, startCleanup, ownerIdentities, runnerPin, runnerSavePin, openRequest, runnerRequest, runnerResult, ownerRequests, deliver, context, REQUEST_TTL_MS, SharedError };
