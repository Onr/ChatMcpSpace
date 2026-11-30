// A native Windows agent connects sharing against the real shared routes and
// service (pg-mem, or PostgreSQL with SHARED_TEST_DATABASE_URL). Only session
// auth and the private inbox endpoints are stubbed. Fixtures are synthetic.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { seedUser } = require('../utils/pgMemTestUtils');
const { openDb } = require('../utils/keyRecoveryDb');
const { generateSharedRunnerBundle } = require('../../src/shared/bundle');

let fixture, dir;
beforeAll(() => { global.crypto = crypto.webcrypto; });
beforeEach(async () => {
  jest.resetModules();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  fixture = await openDb();
  jest.doMock('../../src/db/connection', () => ({ query: (sql, args) => fixture.query(sql, args), getClient: () => fixture.pool.connect() }));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-sharing-runtime-'));
});
afterEach(async () => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
  await fixture.cleanup();
  delete process.env.FEATURE_SHARED_CONVERSATIONS;
});

test('a native Windows agent registers a live trusted runtime, so the sharing switch can turn on', async () => {
  process.env.FEATURE_SHARED_CONVERSATIONS = 'true';
  // Protocol-2 runtime columns from 044 (its device foreign key needs 043).
  await fixture.query('ALTER TABLE shared_runtimes ADD COLUMN IF NOT EXISTS protocol_version INTEGER NOT NULL DEFAULT 1');
  await fixture.query('ALTER TABLE shared_runtimes ADD COLUMN IF NOT EXISTS device_id UUID');
  const owner = await seedUser(fixture.query, { email: 'windows-owner@example.test' });
  const agentId = crypto.randomUUID();
  await fixture.query("INSERT INTO agents(agent_id,user_id,agent_name,position,runtime_config,allowed_permissions) VALUES($1,$2,'Windows Helper',0,$3,$4)",
    [agentId, owner.userId, JSON.stringify({ model_provider: 'codex', model: 'default', sandbox_mode: 'read-only' }), JSON.stringify({ codex: { '--sandbox': ['read-only'] } })]);
  // The same scopes /runtime-enroll issues to native Windows installations.
  const credential = await require('../../src/services/agentCredentialService').issueScopedCredential({ agentId, scopes: [
    'agent.messages.write', 'agent.questions.write', 'agent.responses.read', 'agent.dm.read', 'agent.dm.write',
    'agent.attachments.read', 'agent.attachments.write', 'agent.history.read', 'agent.stop.write'] });
  const credentialId = credential.credentialId || credential.credential_id;
  expect(credentialId).toBeTruthy();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { userId: owner.userId };
    req.authContext = { type: 'agent_token', agentId, agentName: 'Windows Helper', credentialId };
    next();
  });
  app.use('/api/agent/shared', require('../../src/shared/routes').agents);
  // Surface route errors in the runner's error message when a test fails.
  app.use((error, _req, res, _next) => res.status(500).json({ error: { message: error.message } }));
  const bundle = path.join(dir, 'shared-runner.js');
  fs.writeFileSync(bundle, generateSharedRunnerBundle());
  const { makeBridge, connectSharing, loadSharing } = require('../../scripts/windows-agent-runner');
  const state = { version: 1, baseUrl: 'https://example.test', agentName: 'Windows Helper', agentId, token: 'agt_fixture',
    key: crypto.randomBytes(32).toString('base64'), history: {}, pending: null,
    native: { project: dir, directory: dir, providers: ['codex'], defaultProvider: 'codex', allowEdits: false,
      current: { model_provider: 'codex', model: 'default', approval_mode: 'suggest', sandbox_mode: 'read-only' } } };
  const fetchImpl = async (url, options = {}) => {
    const route = String(url).replace(state.baseUrl, '');
    const reply = (json, status = 200) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
    if (route === '/api/agent/sharing-status') return reply({ enabled: true });
    if (route.startsWith('/api/agent/shared/')) {
      let call = request(app)[(options.method || 'GET').toLowerCase()](route);
      for (const [name, value] of Object.entries(options.headers || {})) call = call.set(name, value);
      const result = await (options.body ? call.send(JSON.parse(options.body)) : call);
      return reply(result.body, result.status);
    }
    if (route.startsWith('/api/agent/responses?')) return reply({ responses: [] });
    if (route.startsWith('/api/agent/encryption-samples')) return reply({ samples: [] });
    return reply({});
  };
  const bridge = makeBridge(state, path.join(dir, 'state.json'), { fetchImpl });
  const runner = await connectSharing(state, bridge, loadSharing(bundle), { fetchImpl });
  await runner.tick();
  const runtime = (await fixture.query('SELECT runtime_id,last_seen_at,capabilities FROM shared_runtimes WHERE agent_id=$1', [agentId])).rows[0];
  expect(runtime.runtime_id).toBe(state.shared.runtimeId);
  // Same rule as runtimeIsLive in chatHistoryImportService (the sharing switch).
  expect(Date.now() - new Date(runtime.last_seen_at).getTime()).toBeLessThan(120000);
  expect(runtime.capabilities).toMatchObject({ executionMode: 'trusted', credentialId });
  const identity = (await fixture.query('SELECT principal FROM shared_identities WHERE principal=$1', [`agent:${agentId}`])).rows[0];
  expect(identity).toBeDefined();
});
