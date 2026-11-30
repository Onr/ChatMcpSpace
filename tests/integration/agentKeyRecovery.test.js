// Browser-first agent key recovery: server relay rules. The runner opens one
// request, only the owner's browser may deliver a sealed envelope while the
// same runner is online, and the envelope is erased once the runner answers.
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { seedUser } = require('../utils/pgMemTestUtils');
const { openDb } = require('../utils/keyRecoveryDb');
const C = require('../../public/js/shared-crypto');

const uid = () => crypto.randomUUID();

let fixture, s, app, alice, bob, agent, runtimeId, pairs, account;

beforeAll(async () => {
  global.crypto = crypto.webcrypto;
  account = await C.newKey();
  pairs = await Promise.all([0, 1, 2].map(i => C.identity(account, 'fixture' + i)));
}, 30000);

beforeEach(async () => {
  jest.resetModules();
  fixture = await openDb();
  jest.doMock('../../src/db/connection', () => ({ query: (sql, args) => fixture.query(sql, args), getClient: async () => { const c = await fixture.pool.connect(); return fixture.wrapClient ? fixture.wrapClient(c) : c; } }));
  s = require('../../src/shared/service');
  // Credential bookkeeping is covered elsewhere; here the runtime id is what matters.
  jest.spyOn(s, 'verifyRuntime').mockResolvedValue();
  alice = await seedUser(fixture.query, { email: 'alice@example.test' });
  bob = await seedUser(fixture.query, { email: 'bob@example.test' });
  agent = uid();
  runtimeId = uid();
  await fixture.query("INSERT INTO agents(agent_id,user_id,agent_name,position,runtime_config,allowed_permissions) VALUES($1,$2,'Shared Agent',0,$3,'{}')",
    [agent, alice.userId, JSON.stringify({ model_provider: 'fixture', model: 'test', sandbox_mode: 'none' })]);
  for (const [i, u] of [alice, bob].entries()) {
    await s.registerIdentity('user:' + u.userId, { ...pairs[i], privateKey: await C.encrypt(account, { test: true }, 'fixture'), displayName: u.email.split('@')[0] });
  }
  await s.registerIdentity('agent:' + agent, { publicKey: pairs[2].publicKey, displayName: 'Shared Agent' }, true);
  await s.registerRuntime(agent, { runtimeId, protocol: 1, profiles: [{ provider: 'fixture', model: 'test' }] });
  process.env.FEATURE_SHARED_CONVERSATIONS = 'true';
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { userId: req.headers['x-test-user'] || alice.userId };
    if (req.headers['x-agent']) req.authContext = { type: 'agent_token', agentId: agent, agentName: 'Shared Agent', credentialId: uid() };
    next();
  });
  app.use('/user/shared', require('../../src/shared/routes').users);
  app.use('/agent/shared', require('../../src/shared/routes').agents);
});

afterEach(async () => { jest.restoreAllMocks(); await fixture.cleanup(); });

const runner = (method, route, body, runtime = runtimeId) => {
  const r = request(app)[method]('/agent/shared' + route).set('x-agent', '1').set('x-shared-runtime', runtime);
  return body === undefined ? r : r.send(body);
};
const owner = (method, route, body, user = alice.userId) => {
  const r = request(app)[method]('/user/shared' + route).set('x-test-user', user);
  return body === undefined ? r : r.send(body);
};
async function sealedFor(req, rawKey = crypto.randomBytes(32)) {
  const sealing = await C.newKey();
  return {
    wrappedKey: await C.wrap(sealing, req.agentPublicKey),
    envelope: await C.encrypt(sealing, { key: rawKey.toString('base64'), agentId: req.agentId, requestId: req.requestId }, req.context)
  };
}

test('healthy runner: open, owner delivers, runner receives and the envelope is erased after the result', async () => {
  const opened = await runner('post', '/key-recovery', { messageId: 'm1' }).expect(200);
  expect(opened.body.request).toMatchObject({ status: 'pending' });
  const listed = (await owner('get', '/key-recovery').expect(200)).body.requests;
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ agentId: agent, agentName: 'Shared Agent', runtimeLive: true, requestId: opened.body.request.requestId, status: 'pending' });
  expect(listed[0].agentPublicKey).toEqual(pairs[2].publicKey);
  expect(listed[0].wrappedKey).toBeUndefined();

  const sealed = await sealedFor(listed[0]);
  await owner('post', `/key-recovery/${listed[0].requestId}`, sealed).expect(200);
  // A second delivery while one is waiting is refused, never overwritten.
  await owner('post', `/key-recovery/${listed[0].requestId}`, sealed).expect(409);
  // The owner's browser never gets the envelope back.
  expect((await owner('get', '/key-recovery')).body.requests[0]).toMatchObject({ status: 'delivered' });
  expect((await owner('get', '/key-recovery')).body.requests[0].envelope).toBeUndefined();

  const polled = (await runner('get', '/key-recovery').expect(200)).body.request;
  expect(polled).toMatchObject({ status: 'delivered', wrappedKey: sealed.wrappedKey, envelope: sealed.envelope });
  await runner('post', `/key-recovery/${polled.requestId}/result`, { status: 'applied' }).expect(200);
  const row = (await fixture.query('SELECT * FROM agent_key_recovery_requests WHERE agent_id=$1', [agent])).rows[0];
  expect(row).toMatchObject({ status: 'applied', wrapped_key: null, envelope: null });
  expect((await owner('get', '/key-recovery')).body.requests[0]).toMatchObject({ status: 'applied' });
  expect((await runner('get', '/key-recovery')).body.request).toBeNull();
});

test('restart resumes the same request; a rejected key can be sent again', async () => {
  const first = (await runner('post', '/key-recovery', { messageId: 'm1' })).body.request;
  const again = (await runner('post', '/key-recovery', { messageId: 'm1' })).body.request;
  expect(again.requestId).toBe(first.requestId);
  const [req] = (await owner('get', '/key-recovery')).body.requests;
  await owner('post', `/key-recovery/${req.requestId}`, await sealedFor(req)).expect(200);
  // Restarted runner: it reopens and still sees the delivered envelope.
  expect((await runner('post', '/key-recovery', { messageId: 'm1' })).body.request).toMatchObject({ requestId: first.requestId, status: 'delivered' });
  await runner('post', `/key-recovery/${req.requestId}/result`, { status: 'rejected', reason: 'mismatch' }).expect(200);
  expect((await owner('get', '/key-recovery')).body.requests[0]).toMatchObject({ status: 'rejected', reason: 'mismatch' });
  await owner('post', `/key-recovery/${req.requestId}`, await sealedFor(req)).expect(200);
  await runner('post', `/key-recovery/${req.requestId}/result`, { status: 'bogus' }).expect(400);
});

test('offline runner: no public key is offered and delivery is refused', async () => {
  await runner('post', '/key-recovery', {});
  await fixture.query("UPDATE shared_runtimes SET last_seen_at=NOW() - INTERVAL '10 minutes' WHERE agent_id=$1", [agent]);
  const [req] = (await owner('get', '/key-recovery')).body.requests;
  expect(req).toMatchObject({ runtimeLive: false, agentPublicKey: null });
  const online = { ...req, agentPublicKey: pairs[2].publicKey };
  const refused = await owner('post', `/key-recovery/${req.requestId}`, await sealedFor(online)).expect(409);
  expect(refused.body.error.message).toMatch(/offline/);
});

test('expired requests are refused and the runner opens a new one', async () => {
  const first = (await runner('post', '/key-recovery', {})).body.request;
  await fixture.query("UPDATE agent_key_recovery_requests SET expires_at=NOW() - INTERVAL '1 minute' WHERE agent_id=$1", [agent]);
  const stale = { requestId: first.requestId, agentId: agent, agentPublicKey: pairs[2].publicKey,
    context: `chatmcp-account-key-recovery:v1:agent:${agent}:request:${first.requestId}` };
  await owner('post', `/key-recovery/${first.requestId}`, await sealedFor(stale)).expect(410);
  expect((await runner('get', '/key-recovery')).body.request).toBeNull();
  const next = (await runner('post', '/key-recovery', {})).body.request;
  expect(next.requestId).not.toBe(first.requestId);
});

const keyRow = async () => (await fixture.query('SELECT status,reason,wrapped_key,envelope FROM agent_key_recovery_requests WHERE agent_id=$1', [agent])).rows[0];
async function deliverOne() {
  await runner('post', '/key-recovery', {}).expect(200);
  const [req] = (await owner('get', '/key-recovery')).body.requests;
  await owner('post', `/key-recovery/${req.requestId}`, await sealedFor(req)).expect(200);
  expect(await keyRow()).toMatchObject({ status: 'delivered', wrapped_key: expect.any(String) });
  return req;
}
const expire = () => fixture.query("UPDATE agent_key_recovery_requests SET expires_at=NOW() - INTERVAL '1 minute' WHERE agent_id=$1", [agent]);

test('expiry: the sweep erases a delivered envelope past its TTL and leaves live ones alone', async () => {
  const keyRecovery = require('../../src/shared/keyRecoveryService');
  await deliverOne();
  expect(await keyRecovery.purgeExpired()).toBe(0);
  expect((await keyRow()).envelope).not.toBeNull();
  await expire();
  expect(await keyRecovery.purgeExpired()).toBe(1);
  // Status is kept for the record; only the sealed key is gone.
  expect(await keyRow()).toMatchObject({ status: 'delivered', wrapped_key: null, envelope: null });
  expect(await keyRecovery.purgeExpired()).toBe(0);
  // The runner never gets an expired envelope, and a reopened request starts clean.
  expect((await runner('get', '/key-recovery')).body.request).toBeNull();
  expect((await runner('post', '/key-recovery', {})).body.request).toMatchObject({ status: 'pending' });
});

test('expiry: reading an expired request erases its envelope without waiting for the sweep', async () => {
  for (const read of [
    () => runner('get', '/key-recovery').expect(200),
    () => owner('get', '/key-recovery').expect(200),
    req => owner('post', `/key-recovery/${req.requestId}`, { wrappedKey: 'A'.repeat(64), envelope: { v: 1, iv: 'A'.repeat(16), data: 'A'.repeat(24) } }).expect(410)
  ]) {
    await fixture.query('DELETE FROM agent_key_recovery_requests WHERE agent_id=$1', [agent]);
    const req = await deliverOne();
    await expire();
    await read(req);
    expect(await keyRow()).toMatchObject({ wrapped_key: null, envelope: null });
  }
});

test('expiry: a request that expires between the read and the write saves nothing', async () => {
  await runner('post', '/key-recovery', {});
  const [req] = (await owner('get', '/key-recovery')).body.requests;
  const sealed = await sealedFor(req);
  // Let deliver() read a live row, then expire it before the conditional write.
  const realQuery = fixture.query;
  let expired = false;
  fixture.query = async (sql, args) => {
    if (!expired && /^\s*UPDATE agent_key_recovery_requests SET status='delivered'/.test(sql)) {
      expired = true;
      await realQuery("UPDATE agent_key_recovery_requests SET expires_at=NOW() - INTERVAL '1 second' WHERE agent_id=$1", [agent]);
    }
    return realQuery(sql, args);
  };
  try {
    await owner('post', `/key-recovery/${req.requestId}`, sealed).expect(409);
  } finally { fixture.query = realQuery; }
  expect(expired).toBe(true);
  expect(await keyRow()).toMatchObject({ status: 'pending', wrapped_key: null, envelope: null });
});

test('expiry uses the database clock, not the app clock (skewed app clock or time zone)', async () => {
  await deliverOne();
  await expire();
  // The app clock runs two hours behind the database: by its own clock the
  // request would still be live. Every decision must follow the database.
  const behind = Date.now() - 2 * 60 * 60 * 1000;
  jest.spyOn(Date, 'now').mockReturnValue(behind);
  expect((await runner('get', '/key-recovery').expect(200)).body.request).toBeNull();
  expect(await keyRow()).toMatchObject({ status: 'delivered', wrapped_key: null, envelope: null });
  expect((await owner('get', '/key-recovery').expect(200)).body.requests).toEqual([]);
  // A fresh request gets its TTL from the database clock too.
  const next = (await runner('post', '/key-recovery', {}).expect(200)).body.request;
  const ttl = (await fixture.query("SELECT expires_at > LOCALTIMESTAMP + INTERVAL '14 minutes' AND expires_at <= LOCALTIMESTAMP + INTERVAL '15 minutes' AS ok FROM agent_key_recovery_requests WHERE agent_id=$1", [agent])).rows[0];
  expect(ttl.ok).toBe(true);
  // An app clock ahead of the database does not expire a live request early.
  Date.now.mockReturnValue(behind + 4 * 60 * 60 * 1000);
  const [live] = (await owner('get', '/key-recovery').expect(200)).body.requests;
  expect(live.requestId).toBe(next.requestId);
});

// Run `before` on the transaction client just before runnerResult's request
// UPDATE. pg-mem only: it enforces no row locks, so these exercise the
// conditional write itself. On real PostgreSQL a write from another
// connection here would wait on runnerResult's locks; the overlap tests below
// cover that.
// Patch one checked-out client; the patch is undone on release, so a pooled
// connection never carries it into another test step.
const hookClient = client => {
  const query = client.query;
  const release = client.release;
  client.release = (...args) => { client.query = query; client.release = release; return release.apply(client, args); };
  return query;
};
const beforeResultWrite = before => {
  let fired = false;
  fixture.wrapClient = client => {
    const query = hookClient(client);
    client.query = async (sql, args) => {
      if (!fired && typeof sql === 'string' && /^\s*UPDATE agent_key_recovery_requests SET status=\$3/.test(sql)) {
        fired = true;
        await before();
      }
      return query.call(client, sql, args);
    };
    return client;
  };
  return () => fired;
};
const memOnly = (name, fn) => (process.env.SHARED_TEST_DATABASE_URL ? test.skip : test)(name, fn);
const realOnly = (name, fn) => (process.env.SHARED_TEST_DATABASE_URL ? test : test.skip)(name, fn, 30000);

memOnly('runner result: a runtime rotated after the reads cannot record a result', async () => {
  const req = await deliverOne();
  const fired = beforeResultWrite(() => fixture.query('UPDATE shared_runtimes SET runtime_id=$2 WHERE agent_id=$1', [agent, uid()]));
  try {
    const res = await runner('post', `/key-recovery/${req.requestId}/result`, { status: 'applied' }).expect(409);
    expect(res.body.error.message).toMatch(/changed/);
  } finally { fixture.wrapClient = null; }
  expect(fired()).toBe(true);
  expect(await keyRow()).toMatchObject({ status: 'delivered', reason: null });
  // The stale runner is refused outright from now on.
  await runner('post', `/key-recovery/${req.requestId}/result`, { status: 'applied' }).expect(403);
});

memOnly('runner result: a second result for the same delivery is refused by the write itself', async () => {
  const req = await deliverOne();
  const fired = beforeResultWrite(() => fixture.query("UPDATE agent_key_recovery_requests SET status='rejected', reason='mismatch', wrapped_key=NULL, envelope=NULL WHERE agent_id=$1", [agent]));
  try {
    await runner('post', `/key-recovery/${req.requestId}/result`, { status: 'applied' }).expect(409);
  } finally { fixture.wrapClient = null; }
  expect(fired()).toBe(true);
  expect(await keyRow()).toMatchObject({ status: 'rejected', reason: 'mismatch' });
});

// Real PostgreSQL: the two operations genuinely overlap, each on its own
// connection, and the test proves one waited on the other's row lock.
const settled = promise => {
  const state = { done: false };
  state.promise = promise.then(v => { state.done = true; return v; }, e => { state.done = true; throw e; });
  return state;
};
async function waitForLockWait(pattern) {
  for (let i = 0; i < 200; i += 1) {
    const rows = (await fixture.query("SELECT query FROM pg_stat_activity WHERE wait_event_type='Lock' AND datname=current_database()")).rows;
    if (rows.some(row => pattern.test(row.query))) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('No session waited on the row lock: ' + pattern);
}
// The same lock-then-update shape as adoptRuntime, left open until commit().
async function beginRotation() {
  const c = await fixture.pool.connect();
  await c.query('BEGIN');
  return {
    c,
    lockAndRotate: async next => {
      // Distinct text so the lock-wait probe can tell this session from runnerResult's.
      await c.query('SELECT agent_id AS rotating FROM shared_runtimes WHERE agent_id=$1 FOR UPDATE', [agent]);
      await c.query('UPDATE shared_runtimes SET runtime_id=$2,last_seen_at=NOW() WHERE agent_id=$1', [agent, next]);
    },
    commit: async () => { try { await c.query('COMMIT'); } finally { c.release(); } }
  };
}

realOnly('overlap: a result posted while a rotation holds the runtime lock waits, then is refused', async () => {
  const req = await deliverOne();
  const rotation = await beginRotation();
  const next = uid();
  await rotation.lockAndRotate(next);
  const result = settled(runner('post', `/key-recovery/${req.requestId}/result`, { status: 'applied' }).then(r => r));
  try {
    await waitForLockWait(/^SELECT runtime_id FROM shared_runtimes WHERE agent_id=\$1 FOR UPDATE/);
    expect(result.done).toBe(false);
  } finally { await rotation.commit(); }
  const res = await result.promise;
  expect(res.status).toBe(403);
  expect(await keyRow()).toMatchObject({ status: 'delivered', reason: null });
  expect((await fixture.query('SELECT runtime_id FROM shared_runtimes WHERE agent_id=$1', [agent])).rows[0].runtime_id).toBe(next);
});

realOnly('overlap: a rotation started while a result holds the runtime lock waits until the result commits', async () => {
  const req = await deliverOne();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let locked;
  const holding = new Promise(resolve => { locked = resolve; });
  let paused = false;
  fixture.wrapClient = client => {
    const query = hookClient(client);
    client.query = async (sql, args) => {
      const out = await query.call(client, sql, args);
      if (!paused && typeof sql === 'string' && /^SELECT runtime_id FROM shared_runtimes WHERE agent_id=\$1 FOR UPDATE/.test(sql)) { paused = true; locked(); await gate; }
      return out;
    };
    return client;
  };
  let rotation;
  try {
    const result = settled(runner('post', `/key-recovery/${req.requestId}/result`, { status: 'applied' }).then(r => r));
    await Promise.race([holding, new Promise((_, reject) => setTimeout(() => reject(new Error('runnerResult never took the runtime lock')), 5000))]);
    rotation = await beginRotation();
    const rotating = settled(rotation.lockAndRotate(uid()));
    await waitForLockWait(/^SELECT agent_id AS rotating FROM shared_runtimes/);
    expect(rotating.done).toBe(false);
    release();
    expect((await result.promise).status).toBe(200);
    await rotating.promise;
    // Committed before the rotation could proceed.
    expect(await keyRow()).toMatchObject({ status: 'applied', wrapped_key: null, envelope: null });
  } finally {
    release();
    fixture.wrapClient = null;
    if (rotation) await rotation.commit();
  }
});

// Every runner route takes the same runtime lock (withCurrentRuntime). Each
// test below holds a real rotation open on its own connection, sends the
// route as the runtime being replaced, proves the route is waiting on the
// runtime row lock, then commits the rotation: the route must be refused and
// must not have read or written anything for the stale runtime.
const RUNTIME_LOCK = /^SELECT runtime_id FROM shared_runtimes WHERE agent_id=\$1 FOR UPDATE/;
async function staleDuringRotation(send) {
  const rotation = await beginRotation();
  const next = uid();
  await rotation.lockAndRotate(next);
  const pending = settled(send().then(r => r));
  try {
    await waitForLockWait(RUNTIME_LOCK);
    expect(pending.done).toBe(false);
  } finally { await rotation.commit(); }
  const res = await pending.promise;
  expect((await fixture.query('SELECT runtime_id FROM shared_runtimes WHERE agent_id=$1', [agent])).rows[0].runtime_id).toBe(next);
  return { res, next };
}

realOnly('overlap: a runner polling while its runtime is rotated away never receives the sealed envelope', async () => {
  const req = await deliverOne();
  const stored = await keyRow();
  const { res, next } = await staleDuringRotation(() => runner('get', '/key-recovery'));
  expect(res.status).toBe(403);
  expect(res.body.request).toBeUndefined();
  const text = JSON.stringify(res.body);
  expect(text).not.toContain(stored.wrapped_key);
  expect(text).not.toContain(JSON.parse(typeof stored.envelope === 'string' ? stored.envelope : JSON.stringify(stored.envelope)).data);
  // The new runtime does not get the old runtime's envelope either; it must open its own request.
  expect((await runner('get', '/key-recovery', undefined, next).expect(200)).body.request).toBeNull();
  expect(await keyRow()).toMatchObject({ status: 'delivered', wrapped_key: stored.wrapped_key });
  expect(req.requestId).toBeTruthy();
});

realOnly('overlap: a rotation started while a runner reads its envelope waits until the read commits', async () => {
  const req = await deliverOne();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let locked;
  const holding = new Promise(resolve => { locked = resolve; });
  let paused = false;
  fixture.wrapClient = client => {
    const query = hookClient(client);
    client.query = async (sql, args) => {
      const out = await query.call(client, sql, args);
      if (!paused && typeof sql === 'string' && RUNTIME_LOCK.test(sql)) { paused = true; locked(); await gate; }
      return out;
    };
    return client;
  };
  let rotation;
  try {
    const read = settled(runner('get', '/key-recovery').then(r => r));
    await Promise.race([holding, new Promise((_, reject) => setTimeout(() => reject(new Error('runnerRequest never took the runtime lock')), 5000))]);
    rotation = await beginRotation();
    const rotating = settled(rotation.lockAndRotate(uid()));
    await waitForLockWait(/^SELECT agent_id AS rotating FROM shared_runtimes/);
    expect(rotating.done).toBe(false);
    release();
    const res = await read.promise;
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({ requestId: req.requestId, status: 'delivered', wrappedKey: expect.any(String) });
    await rotating.promise;
  } finally {
    release();
    fixture.wrapClient = null;
    if (rotation) await rotation.commit();
  }
});

realOnly('overlap: a runner whose runtime is rotated away cannot open a request', async () => {
  const { res, next } = await staleDuringRotation(() => runner('post', '/key-recovery', { messageId: 'm1' }));
  expect(res.status).toBe(403);
  expect((await fixture.query('SELECT COUNT(*)::int AS n FROM agent_key_recovery_requests WHERE agent_id=$1', [agent])).rows[0].n).toBe(0);
  // The new runtime opens its request normally; nothing stale is left to block it.
  expect((await runner('post', '/key-recovery', { messageId: 'm1' }, next).expect(200)).body.request).toMatchObject({ status: 'pending' });
  expect((await fixture.query('SELECT runtime_id FROM agent_key_recovery_requests WHERE agent_id=$1', [agent])).rows[0].runtime_id).toBe(next);
});

realOnly('overlap: a runner whose runtime is rotated away cannot replace the identity pin', async () => {
  const trusted = pinFor();
  await runner('put', '/key-recovery/identity-pin', { pin: trusted }).expect(200);
  const { res } = await staleDuringRotation(() => runner('put', '/key-recovery/identity-pin', { pin: pinFor(), replace: true }));
  expect(res.status).toBe(403);
  const rows = (await fixture.query('SELECT pin FROM agent_identity_pins WHERE agent_id=$1', [agent])).rows;
  expect(rows).toHaveLength(1);
  expect(typeof rows[0].pin === 'string' ? JSON.parse(rows[0].pin) : rows[0].pin).toEqual(trusted);
});

realOnly('overlap: a runner whose runtime is rotated away cannot publish a first identity pin', async () => {
  const { res } = await staleDuringRotation(() => runner('put', '/key-recovery/identity-pin', { pin: pinFor() }));
  expect(res.status).toBe(403);
  expect((await fixture.query('SELECT COUNT(*)::int AS n FROM agent_identity_pins WHERE agent_id=$1', [agent])).rows[0].n).toBe(0);
});

realOnly('overlap: a runner whose runtime is rotated away cannot read the identity pin', async () => {
  await runner('put', '/key-recovery/identity-pin', { pin: pinFor() }).expect(200);
  const { res } = await staleDuringRotation(() => runner('get', '/key-recovery/identity-pin'));
  expect(res.status).toBe(403);
  expect(res.body.pin).toBeUndefined();
});

realOnly('real PG: two concurrent first pin publishes; one wins, the other gets 409, not 500', async () => {
  const [first, second] = [pinFor(), pinFor()];
  const results = await Promise.all([first, second].map(pin => runner('put', '/key-recovery/identity-pin', { pin })));
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(results.find(r => r.status === 409).body.error.message).toMatch(/already published/);
  const winner = results[0].status === 200 ? first : second;
  const rows = (await fixture.query('SELECT pin FROM agent_identity_pins WHERE agent_id=$1', [agent])).rows;
  expect(rows).toHaveLength(1);
  expect(typeof rows[0].pin === 'string' ? JSON.parse(rows[0].pin) : rows[0].pin).toEqual(winner);
});

test('expiry: the server starts a background sweep that runs at once and can be stopped', async () => {
  const keyRecovery = require('../../src/shared/keyRecoveryService');
  await deliverOne();
  await expire();
  const set = jest.spyOn(global, 'setInterval');
  const clear = jest.spyOn(global, 'clearInterval');
  const stop = keyRecovery.startCleanup(60000);
  try {
    // The first sweep runs immediately, not a minute later.
    for (let i = 0; i < 50 && (await keyRow()).envelope !== null; i++) await new Promise(r => setTimeout(r, 20));
    expect(await keyRow()).toMatchObject({ wrapped_key: null, envelope: null });
    expect(set).toHaveBeenCalledWith(expect.any(Function), 60000);
  } finally { stop(); }
  expect(clear).toHaveBeenCalledWith(set.mock.results.find((_, i) => set.mock.calls[i][1] === 60000).value);
  expect(require('fs').readFileSync(require('path').join(__dirname, '../../server.js'), 'utf8'))
    .toContain("require('./src/shared/keyRecoveryService').startCleanup()");
});

test('only the registered runtime may open or read a request', async () => {
  await runner('post', '/key-recovery', {}, uid()).expect(403);
  await runner('post', '/key-recovery', {}).expect(200);
  await runner('get', '/key-recovery', undefined, uid()).expect(403);
});

test('invitee: accepting an invitation gives no key access and no view of the owner\'s key recovery', async () => {
  const room = await s.create(alice.userId, { agentId: agent, title: 'Shared work' });
  await s.invite(alice.userId, room.id, { email: bob.email, role: 'participant' });
  await s.accept(bob.userId, room.id);
  const envelopes = async principal => (await fixture.query('SELECT key_version FROM shared_key_envelopes WHERE conversation_id=$1 AND principal=$2', [room.id, principal])).rows;
  // Accepted but not yet provisioned: no room key for Bob.
  expect(await envelopes('user:' + bob.userId)).toEqual([]);
  expect((await fixture.query('SELECT status FROM shared_members WHERE conversation_id=$1 AND user_id=$2', [room.id, bob.userId])).rows[0].status).toBe('pending');

  await runner('post', '/key-recovery', {});
  const [req] = (await owner('get', '/key-recovery')).body.requests;
  expect((await owner('get', '/key-recovery', undefined, bob.userId)).body.requests).toEqual([]);
  await owner('post', `/key-recovery/${req.requestId}`, await sealedFor(req), bob.userId).expect(404);

  // The owner's browser provisions the room key; only then does Bob get one.
  const detail = await s.get(alice.userId, room.id);
  const roomKey = await C.newKey();
  const recipients = [...detail.members.filter(m => ['pending', 'active'].includes(m.status)).map(m => ['user:' + m.user_id, m.public_key]), ['agent:' + agent, pairs[2].publicKey]];
  await s.provision(alice.userId, room.id, { membershipVersion: detail.room.membership_version, keyVersion: detail.room.key_version,
    envelopes: await Promise.all(recipients.map(async ([principal, publicKey]) => ({ principal, keyVersion: 1, wrappedKey: await C.wrap(roomKey, publicKey) }))) });
  expect(await envelopes('user:' + bob.userId)).toEqual([{ key_version: 1 }]);
}, 30000);

const pinFor = () => ({ v: 1, iv: crypto.randomBytes(12).toString('base64'), data: crypto.randomBytes(80).toString('base64') });

test('identity pins: only the current runner publishes; replacing needs replace=true; owners only read; browsers have no write route', async () => {
  const listed = (await owner('get', '/key-recovery/identities').expect(200)).body.identities;
  expect(listed).toEqual([{ agentId: agent, agentName: 'Shared Agent', publicKey: pairs[2].publicKey, identityPin: null }]);
  // No browser route can create or replace a pin (the first-sight hole).
  for (const route of [`/key-recovery/identities/${agent}/pin`, '/key-recovery/identity-pin']) {
    const res = await owner('put', route, { pin: pinFor(), replace: true });
    expect(res.status).not.toBe(200);
  }
  expect((await fixture.query('SELECT COUNT(*)::int AS n FROM agent_identity_pins')).rows[0].n).toBe(0);
  // A replaced or stale runtime cannot publish or read.
  await runner('put', '/key-recovery/identity-pin', { pin: pinFor() }, uid()).expect(403);
  await runner('get', '/key-recovery/identity-pin', undefined, uid()).expect(403);
  expect((await runner('get', '/key-recovery/identity-pin').expect(200)).body.pin).toBeNull();
  const pin = pinFor();
  expect((await runner('put', '/key-recovery/identity-pin', { pin }).expect(200)).body).toEqual({ ok: true, replaced: false });
  expect((await runner('get', '/key-recovery/identity-pin')).body.pin).toEqual(pin);
  expect((await owner('get', '/key-recovery/identities')).body.identities[0].identityPin).toEqual(pin);
  await runner('put', '/key-recovery/identity-pin', { pin: pinFor() }).expect(409);
  const replaced = pinFor();
  expect((await runner('put', '/key-recovery/identity-pin', { pin: replaced, replace: true }).expect(200)).body.replaced).toBe(true);
  // The pin travels with the recovery request so the browser can check it.
  await runner('post', '/key-recovery', {});
  expect((await owner('get', '/key-recovery')).body.requests[0].identityPin).toEqual(replaced);
  // Bob does not own the agent and sees nothing.
  expect((await owner('get', '/key-recovery/identities', undefined, bob.userId)).body.identities).toEqual([]);
  await runner('put', '/key-recovery/identity-pin', { pin: { v: 1, iv: 'short', data: 'x' }, replace: true }).expect(400);
});

// Holds every query matching `pattern` until `count` of them have arrived, so
// concurrent requests are forced to read before either one writes.
// pg-mem only enforces no row locks, so this holds `count` callers after the
// matching query, on the pool or on a route's transaction client.
function barrierOn(pattern, count = 2) {
  const waiting = [];
  const real = fixture.query;
  const hold = async (sql, result) => {
    if (typeof sql === 'string' && pattern.test(sql) && waiting.length < count) {
      await new Promise(resolve => {
        waiting.push(resolve);
        if (waiting.length === count) waiting.forEach(release => release());
      });
    }
    return result;
  };
  fixture.query = async (sql, args) => hold(sql, await real(sql, args));
  fixture.wrapClient = client => {
    const query = hookClient(client);
    client.query = async (sql, args) => hold(sql, await query.call(client, sql, args));
    return client;
  };
  return () => { fixture.query = real; fixture.wrapClient = null; return waiting.length; };
}

test('race: two browsers delivering at once; exactly one is saved and the other gets 409, not a false success', async () => {
  await runner('post', '/key-recovery', { messageId: 'm1' });
  const [req] = (await owner('get', '/key-recovery')).body.requests;
  const [a, b] = [await sealedFor(req), await sealedFor(req)];
  const release = barrierOn(/FROM agent_key_recovery_requests k\s+JOIN agents a/);
  const results = await Promise.all([a, b].map(sealed => owner('post', `/key-recovery/${req.requestId}`, sealed)));
  expect(release()).toBe(2); // both read the request as pending before either wrote
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  const winner = results[0].status === 200 ? a : b;
  expect(results.find(r => r.status === 409).body.error.message).toMatch(/changed while the key was being sent/);
  // The saved envelope is the winner's, intact; the runner sees exactly that.
  const polled = (await runner('get', '/key-recovery')).body.request;
  expect(polled).toMatchObject({ status: 'delivered', wrappedKey: winner.wrappedKey, envelope: winner.envelope });
});

test('race: a runner answer landing between read and write makes delivery fail cleanly', async () => {
  await runner('post', '/key-recovery', { messageId: 'm1' });
  const [req] = (await owner('get', '/key-recovery')).body.requests;
  await owner('post', `/key-recovery/${req.requestId}`, await sealedFor(req)).expect(200);
  await runner('post', `/key-recovery/${req.requestId}/result`, { status: 'rejected', reason: 'mismatch' }).expect(200);
  // Browser reads "rejected"; before it writes, another browser resends and the runner applies it.
  const real = fixture.query;
  let interleaved = false;
  fixture.query = async (sql, args) => {
    const result = await real(sql, args);
    if (!interleaved && /FROM agent_key_recovery_requests k\s+JOIN agents a/.test(sql)) {
      interleaved = true;
      await real("UPDATE agent_key_recovery_requests SET status='applied', wrapped_key=NULL, envelope=NULL WHERE agent_id=$1", [agent]);
    }
    return result;
  };
  const late = await owner('post', `/key-recovery/${req.requestId}`, await sealedFor(req));
  fixture.query = real;
  expect(late.status).toBe(409);
  const row = (await fixture.query('SELECT status, wrapped_key FROM agent_key_recovery_requests WHERE agent_id=$1', [agent])).rows[0];
  expect(row).toEqual({ status: 'applied', wrapped_key: null });
});

// pg-mem only: on real PostgreSQL the second publish waits on the runtime lock
// held by the first, so both can never reach the barrier (see the overlap test).
memOnly('race: two concurrent first pin publishes; one wins, the other gets 409, not 500', async () => {
  const [first, second] = [pinFor(), pinFor()];
  const release = barrierOn(/SELECT agent_id FROM agent_identity_pins WHERE agent_id=\$1/);
  const results = await Promise.all([first, second].map(pin => runner('put', '/key-recovery/identity-pin', { pin })));
  expect(release()).toBe(2); // both saw "no pin yet" before either inserted
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(results.find(r => r.status === 409).body.error.message).toMatch(/already published/);
  const winner = results[0].status === 200 ? first : second;
  const stored = (await fixture.query('SELECT pin FROM agent_identity_pins WHERE agent_id=$1', [agent])).rows;
  expect(stored).toHaveLength(1);
  expect((await owner('get', '/key-recovery/identities')).body.identities[0].identityPin).toEqual(winner);
});

// Runners use scoped agent tokens; an unmapped route is a 403 for them. Every
// runner-side key-recovery call must map to a scope the enrolment token holds.
test('scoped runner tokens are allowed on every runner key-recovery route', () => {
  const { requiredScopeForRequest } = jest.requireActual('../../src/middleware/authMiddleware');
  const route = (method, path) => requiredScopeForRequest({ method, path });
  expect(route('POST', '/shared/key-recovery')).toBe('agent.messages.write');
  expect(route('GET', '/shared/key-recovery')).toBe('agent.responses.read');
  expect(route('GET', '/shared/key-recovery/identity-pin')).toBe('agent.responses.read');
  expect(route('PUT', '/shared/key-recovery/identity-pin')).toBe('agent.messages.write');
  expect(route('POST', '/shared/key-recovery/00000000-0000-4000-8000-000000000000/result')).toBe('agent.messages.write');
  expect(route('GET', '/encryption-samples')).toBe('agent.responses.read');
});
