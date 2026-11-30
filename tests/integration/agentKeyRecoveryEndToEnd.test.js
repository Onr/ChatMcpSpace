// End to end: the real shared runner, the real key-recovery routes and
// service on a database (pg-mem, or real PostgreSQL with
// SHARED_TEST_DATABASE_URL), and the real browser module's send(). Only the
// runner's non-recovery agent endpoints (inbox, acquire, owner samples) and
// session/runtime-credential middleware are stubbed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { seedUser } = require('../utils/pgMemTestUtils');
const { openDb } = require('../utils/keyRecoveryDb');
const C = require('../../public/js/shared-crypto');
const recovery = require('../../public/js/agent-key-recovery');
const { Bridge, seal, open } = require('../../scripts/external-agent-bridge');
const { SharedRunner } = require('../../scripts/shared-agent-runner');

const SALT = Buffer.alloc(32, 9).toString('base64');
const derive = password => crypto.pbkdf2Sync(password, Buffer.from(SALT, 'base64'), 100000, 32, 'sha256').toString('base64');
const PASSWORD = 'fixture-e2e-password';
const ACCOUNT_KEY = derive(PASSWORD);
const WRONG_KEY = derive('fixture-e2e-typo');
const OTHER_KEY = derive('fixture-e2e-other');
const uid = () => crypto.randomUUID();
const browserKey = b64 => crypto.webcrypto.subtle.importKey('raw', Buffer.from(b64, 'base64'), 'AES-GCM', true, ['encrypt', 'decrypt']);

let fixture, s, app, alice, agentId, state, dir, wire;

beforeAll(() => { global.crypto = crypto.webcrypto; });

beforeEach(async () => {
  jest.resetModules();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  fixture = await openDb();
  expect(fixture.real).toBe(Boolean(process.env.SHARED_TEST_DATABASE_URL));
  jest.doMock('../../src/db/connection', () => ({ query: (sql, args) => fixture.query(sql, args), getClient: () => fixture.pool.connect() }));
  s = require('../../src/shared/service');
  jest.spyOn(s, 'verifyRuntime').mockResolvedValue();
  alice = await seedUser(fixture.query, { email: 'e2e-owner@example.test' });
  agentId = uid();
  await fixture.query("INSERT INTO agents(agent_id,user_id,agent_name,position,runtime_config,allowed_permissions) VALUES($1,$2,'helper',0,$3,'{}')",
    [agentId, alice.userId, JSON.stringify({ model_provider: 'test', model: 'test', sandbox_mode: 'none' })]);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bkr-e2e-'));
  // The runner's local state: its shared identity is wrapped by its own (wrong) key.
  state = {
    version: 1, baseUrl: 'http://127.0.0.1:1', agentName: 'helper', agentId,
    token: 'fixture', key: WRONG_KEY, history: {}, pending: null,
    shared: { runtimeId: uid(), pending: null, privateExecution: null }
  };
  state.shared.identity = await C.identity(await C.aes(state.key), 'agent:' + agentId);
  await s.registerIdentity('agent:' + agentId, { publicKey: state.shared.identity.publicKey, displayName: 'helper' }, true);
  await s.registerRuntime(agentId, { runtimeId: state.shared.runtimeId, protocol: 1, profiles: [{ provider: 'test', model: 'test' }] });
  process.env.FEATURE_SHARED_CONVERSATIONS = 'true';
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    // Production: session for the owner; requireApiKey sets the token's own user for the runner.
    req.user = { userId: alice.userId };
    if (req.headers['x-agent']) req.authContext = { type: 'agent_token', agentId, agentName: 'helper', credentialId: uid() };
    next();
  });
  app.use('/api/user/shared', require('../../src/shared/routes').users);
  app.use('/api/agent/shared', require('../../src/shared/routes').agents);
  wire = [];
});

afterEach(async () => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
  await fixture.cleanup();
});

// The runner talks HTTP: key-recovery calls go to the real routes; the rest is a small stub.
function runnerFor(inbox, replies) {
  const fetchImpl = async (url, options = {}) => {
    const route = String(url).replace(state.baseUrl, '');
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    wire.push(options.body || '');
    const reply = (json, status = 200) => new Response(JSON.stringify(json), { status });
    if (route.startsWith('/api/agent/shared/key-recovery')) {
      let r = request(app)[method.toLowerCase()](route).set('x-agent', '1');
      for (const [k, v] of Object.entries(options.headers || {})) if (/^x-shared-runtime$/i.test(k)) r = r.set(k, v);
      const res = await (body === undefined ? r : r.send(body));
      wire.push(JSON.stringify(res.body));
      return reply(res.body, res.status);
    }
    if (route.startsWith('/api/agent/responses?')) return reply({ responses: inbox.splice(0, 1) });
    if (route.startsWith('/api/agent/messages/direct?')) return reply({ messages: [] });
    if (route === '/api/agent/shared/acquire') return reply({ config: { model_provider: 'test', model: 'test' } });
    if (route === '/api/agent/encryption-samples') return reply({ samples: [] });
    if (route === '/api/agent/encryption-samples?from=owner') return reply({ samples: [seal('owner wrote this', ACCOUNT_KEY)] });
    if (route === '/api/agent/messages' && method === 'POST') { replies.push(body); return reply({ ok: true }); }
    return reply({});
  };
  return async () => {
    const bridge = new Bridge(state, { file: path.join(dir, 'agent.json'), runtimeKey: 'managed-local', sharedFiles: true });
    const runner = new SharedRunner(bridge, [{ provider: 'test', model: 'test', command: ['node', 'unused'] }], {
      fetchImpl, invoke: jest.fn(async () => 'Summary ready'), recoveryCommand: null
    });
    runner.register = jest.fn().mockResolvedValue();
    runner.sharedTurn = jest.fn().mockResolvedValue(false);
    bridge.heartbeat = jest.fn().mockResolvedValue();
    runner.agentId = agentId;
    runner.privateKey = await C.privateKey(await C.aes(state.key), state.shared.identity.privateKey, 'agent:' + agentId);
    return runner;
  };
}

// The owner's browser: the real module, its API calls sent to the real owner routes.
async function browserFor(unlockedB64, errors = []) {
  const unlocked = await browserKey(unlockedB64);
  return recovery.create({
    C, subtle: crypto.webcrypto.subtle, remembered: new Set(),
    async api(method, route, body) {
      let r = request(app)[method.toLowerCase()]('/api/user/shared/key-recovery' + route);
      if (body !== undefined) { wire.push(JSON.stringify(body)); r = r.send(body); }
      const res = await r;
      wire.push(JSON.stringify(res.body));
      if (res.status >= 400) throw new Error(res.body?.error?.message || 'failed');
      return res.body;
    },
    getKey: async () => unlocked,
    samples: async () => [seal('owner wrote this', ACCOUNT_KEY)],
    matches: async (key, samples) => {
      const raw = Buffer.from(await crypto.webcrypto.subtle.exportKey('raw', key)).toString('base64');
      return samples.some(x => { try { open(x, raw); return true; } catch (_) { return false; } });
    },
    onError: message => errors.push(message)
  });
}

const row = async () => (await fixture.query('SELECT status, reason, wrapped_key, envelope FROM agent_key_recovery_requests WHERE agent_id=$1', [agentId])).rows[0];
const waiting = () => [{ messageId: uid(), encrypted: true, content: seal('Please summarize', ACCOUNT_KEY) }];

async function publishPinWhileKeyMatched() {
  state.messageKey = ACCOUNT_KEY;
  const runner = await runnerFor([], [])();
  expect(await runner.pinIdentity()).toBe('published');
  delete state.messageKey; // later the saved key goes wrong (the case recovery is for)
}

test('pinned agent with a wrong key: runner asks, browser verifies the pin and sends, runner adopts and answers', async () => {
  await publishPinWhileKeyMatched();
  const replies = [];
  const runner = await runnerFor(waiting(), replies)();
  await runner.tick();
  expect(await row()).toMatchObject({ status: 'pending', wrapped_key: null });
  expect(replies.find(r => r.encrypted === false).content).toContain('Send decryption key');

  const ui = await browserFor(ACCOUNT_KEY);
  const [req] = await ui.refresh();
  expect(req).toMatchObject({ agentId, status: 'pending', runtimeLive: true });
  expect(ui.state.trust[agentId]).toBe('trusted');
  await ui.send(req);
  expect(await row()).toMatchObject({ status: 'delivered' });

  await runner.tick();
  const answer = replies.find(r => r.encrypted === true);
  expect(open(answer.content, ACCOUNT_KEY)).toBe('Summary ready');
  expect(state.messageKey).toBe(ACCOUNT_KEY);
  expect(await row()).toMatchObject({ status: 'applied', wrapped_key: null, envelope: null });
  expect((await ui.refresh())[0].status).toBe('applied');
  const all = JSON.stringify(wire);
  expect(all).not.toContain(ACCOUNT_KEY);
  expect(all).not.toContain(PASSWORD);
}, 60000);

test('legacy unpinned agent with a wrong key: the browser fails closed and the runner gives terminal steps', async () => {
  const replies = [];
  const runner = await runnerFor(waiting(), replies)();
  await runner.tick();
  expect(replies.find(r => r.encrypted === false).content).not.toContain('Send decryption key');
  const ui = await browserFor(ACCOUNT_KEY);
  const [req] = await ui.refresh();
  expect(ui.state.trust[agentId]).toBe('unpinned');
  await ui.send(req);
  expect(await row()).toMatchObject({ status: 'pending', wrapped_key: null });
  // The wrong-key runner cannot publish a pin either: its key opens no owner message.
  expect(await runner.pinIdentity()).toBe('unverified');
  expect((await fixture.query('SELECT count(*)::int AS n FROM agent_identity_pins')).rows[0].n).toBe(0);
}, 60000);

test('server swaps the agent public key after the pin: the browser refuses and nothing is delivered', async () => {
  await publishPinWhileKeyMatched();
  const runner = await runnerFor(waiting(), [])();
  await runner.tick();
  const impostor = await C.identity(await C.newKey(), 'impostor');
  await fixture.query('UPDATE shared_identities SET public_key=$2 WHERE principal=$1', ['agent:' + agentId, JSON.stringify(impostor.publicKey)]);
  const ui = await browserFor(ACCOUNT_KEY);
  const [req] = await ui.refresh();
  expect(ui.state.trust[agentId]).toBe('substituted');
  await ui.send(req);
  expect(await row()).toMatchObject({ status: 'pending', wrapped_key: null });
}, 60000);

test('browser unlocked with another key: it sends nothing', async () => {
  await publishPinWhileKeyMatched();
  const runner = await runnerFor(waiting(), [])();
  await runner.tick();
  const ui = await browserFor(OTHER_KEY);
  const [req] = await ui.refresh();
  await ui.send(req);
  expect(ui.state.local[req.requestId]).toBe('mismatch');
  expect(await row()).toMatchObject({ status: 'pending', wrapped_key: null });
}, 60000);

test('two browsers press Send at the same moment: one envelope is stored, one browser is told it lost', async () => {
  await publishPinWhileKeyMatched();
  const replies = [];
  const runner = await runnerFor(waiting(), replies)();
  await runner.tick();
  const errors = [];
  const [a, b] = [await browserFor(ACCOUNT_KEY, errors), await browserFor(ACCOUNT_KEY, errors)];
  const [[reqA], [reqB]] = [await a.refresh(), await b.refresh()];
  await Promise.all([a.send(reqA), b.send(reqB)]);
  expect(await row()).toMatchObject({ status: 'delivered' });
  expect(errors.length).toBeLessThanOrEqual(1);
  if (errors.length) expect(errors[0]).toMatch(/already waiting|changed while/);
  await runner.tick();
  expect(open(replies.find(r => r.encrypted === true).content, ACCOUNT_KEY)).toBe('Summary ready');
  expect(await row()).toMatchObject({ status: 'applied' });
}, 60000);
