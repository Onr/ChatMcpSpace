#!/usr/bin/env node
// Browser key recovery, end to end, for a freshly created disposable agent.
//
// Real: PostgreSQL (the src/db/connection pool, pointed by DB_* at a disposable
// cluster), express-session, CSRF middleware, session auth, scoped agent-token
// auth (requireApiKey + scope table), userApiRoutes, agentApiRoutes (including
// /encryption-samples?from=owner and the shared key-recovery routes), the
// shared runner + bridge over HTTP, the rendered dashboard.ejs/layout.ejs, and
// headless Chromium running encryption.js + agent-key-recovery.js.
// Fixture-only: login (sets the session directly), the provider call (an
// in-process invoke), and the dashboard's server-side render data.
//
// Run only against a throwaway database:
//   DB_HOST=/dev/shm/<cluster> DB_USER=... DB_NAME=... \
//   PLAYWRIGHT_BROWSERS_PATH=node_modules/.cache/ms-playwright \
//   node tests/e2e/agent-key-recovery.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert/strict');

if (!process.env.DB_HOST || !process.env.DB_HOST.startsWith('/dev/shm/') || process.env.BKR_E2E_DISPOSABLE !== '1') {
  console.error('Refusing to run: point DB_HOST at a disposable /dev/shm cluster socket and set BKR_E2E_DISPOSABLE=1.');
  process.exit(2);
}
process.env.FEATURE_SHARED_CONVERSATIONS = 'true';
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const express = require('express');
const session = require('express-session');
const ejs = require('ejs');
const { chromium } = require('@playwright/test');
const { query, closePool } = require('../../src/db/connection');
const { assetUrl } = require('../../src/utils/assetUrl');
const { Bridge, seal, open, loadState, saveState } = require('../../scripts/external-agent-bridge');
const { SharedRunner } = require('../../scripts/shared-agent-runner');
const C = require('../../public/js/shared-crypto');

const OUT = process.env.BKR_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'bkr-e2e-out-'));
const render = (file, data = {}) => ejs.renderFile(path.join(__dirname, '../../views', file), { assetUrl, ...data });
const derive = (password, salt) => crypto.pbkdf2Sync(password, Buffer.from(salt, 'base64'), 100000, 32, 'sha256').toString('base64');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const steps = [];
const step = (name, detail = '') => { steps.push({ name, detail }); console.log(`ok - ${name}${detail ? ` (${detail})` : ''}`); };

async function waitFor(fn, label, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('Timed out waiting for ' + label);
    await sleep(250);
  }
}

async function main() {
  const run = crypto.randomUUID().slice(0, 8);
  const salt = crypto.randomBytes(32).toString('base64');
  // Fixture password for a throwaway account in a throwaway database.
  const PASSWORD = `fixture-owner-${run}`;
  const ACCOUNT_KEY = derive(PASSWORD, salt);
  const WRONG_KEY = derive(`fixture-typo-${run}`, salt);
  const userId = crypto.randomUUID();
  const email = `bkr-e2e-${run}@example.test`;
  await query(`INSERT INTO users(user_id,email,password_hash,api_key,script_token,encryption_salt,email_verified)
    VALUES($1,$2,'fixture-not-a-hash',$3,$4,$5,TRUE)`, [userId, email, 'fixture-' + crypto.randomUUID(), 'fixture-' + crypto.randomUUID(), salt]);
  const agentId = crypto.randomUUID();
  const agentName = `Recovery Fixture ${run}`;
  await query("INSERT INTO agents(agent_id,user_id,agent_name,position,runtime_config,allowed_permissions) VALUES($1,$2,$3,0,$4,'{}')",
    [agentId, userId, agentName, JSON.stringify({ model_provider: 'fixture', model: 'test', sandbox_mode: 'none' })]);
  // Same scopes the real runtime enrolment issues (agentApiRoutes POST /runtime/enroll).
  const { issueScopedCredential } = require('../../src/services/agentCredentialService');
  const credential = await issueScopedCredential({ agentId, scopes: [
    'agent.messages.write', 'agent.questions.write', 'agent.responses.read', 'agent.dm.read', 'agent.dm.write',
    'agent.attachments.read', 'agent.attachments.write', 'agent.history.read', 'agent.stop.write'] });
  step('fresh disposable user and agent created', `agent ${agentId}`);

  // Server: real routers behind real session/CSRF/auth middleware.
  const { csrfProtection, validateCsrfToken } = require('../../src/middleware/csrfMiddleware');
  const wire = [];
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    const entry = { method: req.method, path: req.originalUrl, status: 0, request: JSON.stringify(req.body || {}), response: '' };
    wire.push(entry);
    const json = res.json.bind(res);
    res.json = body => { entry.response = JSON.stringify(body); return json(body); };
    res.on('finish', () => { entry.status = res.statusCode; });
    next();
  });
  app.use(session({ secret: 'bkr-e2e-' + run, resave: false, saveUninitialized: false }));
  app.use(express.static(path.join(__dirname, '../../public')));
  app.get('/fixture/login', (req, res) => { req.session.userId = userId; req.session.email = email; res.redirect('/fixture/dashboard'); });
  app.get('/fixture/dashboard', csrfProtection, async (req, res, next) => {
    try {
      const body = await render('dashboard.ejs', {
        agents: [{ agentId, name: agentName, position: 0, highestPriority: 'low', unreadCount: 0, marbleSvg: '' }],
        encryptionSalt: salt, isGoogleAuth: false, groups: [], csrfToken: res.locals.csrfToken, cspNonce: 'fixture',
        user: { userId, email }, featureInPlaceAgentSharing: true,
        DeviceBadge: require('../../public/js/device-badge'),
        safeJsonForScript: require('../../src/utils/safeJsonHelper').safeJsonForScript
      });
      res.send(await render('layout.ejs', { body, user: { userId, email }, currentPath: '/dashboard',
        pageBodyClass: 'dashboard-page', cspNonce: 'fixture', title: 'Key recovery e2e' }));
    } catch (e) { next(e); }
  });
  app.use('/api/agent', require('../../src/routes/agentApiRoutes'));
  app.use('/api/user', csrfProtection, validateCsrfToken, require('../../src/routes/userApiRoutes'));
  app.use((e, _req, res, _next) => { console.error('Fixture error:', e.message); res.status(e.status || 500).json({ error: { message: e.message } }); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bkr-e2e-runner-'));
  const stateFile = path.join(dir, 'agent.json');
  // The runner as paired with the correct password.
  saveState(stateFile, { version: 1, baseUrl, agentId, agentName, token: credential.token, key: ACCOUNT_KEY,
    encryptionSalt: salt, history: {}, pending: null });

  const replies = [];
  async function startRunner() {
    const state = loadState(stateFile);
    const bridge = new Bridge(state, { file: stateFile, attachmentDir: path.join(dir, 'files'), runtimeKey: 'managed-local', sharedFiles: true });
    const runner = new SharedRunner(bridge, [{ provider: 'fixture', model: 'test', command: ['node', 'fixture'] }], {
      recoveryCommand: null,
      invoke: async (_profile, messages) => { const text = 'Recovered answer ' + replies.length; replies.push({ messages, text }); return text; }
    });
    await runner.initialize();
    await runner.checkMessageKey();
    return { runner, bridge, state };
  }
  const ownerRows = async () => (await query('SELECT * FROM agent_key_recovery_requests WHERE agent_id=$1', [agentId])).rows[0];
  const pinRow = async () => (await query('SELECT pin, updated_at FROM agent_identity_pins WHERE agent_id=$1', [agentId])).rows[0];
  const agentMessages = async () => (await query('SELECT content, encrypted, created_at FROM messages WHERE agent_id=$1 ORDER BY created_at', [agentId])).rows;

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  // The owner unlocked private chats in this browser (scoped storage key, as encryption.js stores it).
  await context.addInitScript(([k, v]) => { if (!localStorage.getItem(k)) localStorage.setItem(k, v); }, [`encryptionKey:${salt}`, ACCOUNT_KEY]);
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(e.message));
  const browserPosts = [];
  page.on('request', r => { if (r.method() === 'POST' && /\/api\/user\/shared\/key-recovery\//.test(r.url())) browserPosts.push(r.url()); });
  await page.goto(baseUrl + '/fixture/login');
  await page.waitForFunction(() => window.AgentKeyRecovery && typeof window.getStoredEncryptionKey === 'function');
  step('real dashboard loaded with agent-key-recovery.js');

  // The owner's browser writes an encrypted message through the real user route.
  async function ownerSends(text) {
    const res = await page.evaluate(async ({ agentId, text }) => {
      const key = await getStoredEncryptionKey();
      const content = await encryptMessage(text, key);
      const csrf = document.querySelector('[data-csrf]')?.dataset.csrf || window.csrfToken
        || document.querySelector('meta[name="csrf-token"]')?.content || '';
      const r = await fetch('/api/user/messages', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ agentId, content, encrypted: true }) });
      return { status: r.status, body: await r.text() };
    }, { agentId, text });
    assert.ok(res.status < 300, 'owner message failed: ' + res.status + ' ' + res.body);
  }

  // Phase 1: the agent works, so its runner publishes an identity pin itself.
  await ownerSends('First message, key is right');
  let { runner } = await startRunner();
  const pinResult = await runner.pinIdentity();
  const pinWrite = wire.filter(w => w.method === 'PUT' && w.path.includes('/key-recovery/identity-pin'));
  assert.equal(pinResult === 'kept' ? 'published' : pinResult, 'published',
    `pinIdentity returned ${pinResult}; pin writes: ${JSON.stringify(pinWrite.map(w => [w.status, w.response]))}`);
  const pinBefore = await pinRow();
  assert.ok(pinBefore, 'agent_identity_pins row missing');
  step('runner published its identity pin over real agent-token auth', `PUT status ${pinWrite.map(w => w.status).join(',') || 'n/a (published at initialize)'}`);
  await waitFor(async () => { await runner.tick(); return (await agentMessages()).some(m => m.encrypted); }, 'first answer');
  const first = (await agentMessages()).filter(m => m.encrypted).pop();
  assert.match(open(first.content, ACCOUNT_KEY), /Recovered answer/);
  step('agent answered the first message with the right key');
  await page.reload();
  await waitFor(() => page.evaluate(id => (JSON.parse(localStorage.getItem('chatmcp-agent-identity-pins') || '[]')).includes(id), agentId), 'browser to remember the trusted pin', 20000);
  step('browser verified the pin and remembered it');
  runner.controller?.abort();

  // Phase 2: the saved key goes stale. The runner restarts with a wrong message key.
  const stale = loadState(stateFile);
  stale.messageKey = WRONG_KEY;
  saveState(stateFile, stale);
  await ownerSends('Second message, runner key is now wrong');
  ({ runner } = await startRunner());
  assert.equal(await runner.pinIdentity(), 'unverified', 'wrong-key runner must not (re)write a pin');
  await waitFor(async () => { await runner.tick(); return (await ownerRows())?.status === 'pending'; }, 'runner to open a recovery request');
  const requestRow = await ownerRows();
  const notice = (await agentMessages()).filter(m => !m.encrypted).pop();
  assert.ok(notice && /Send decryption key/.test(notice.content), 'runner notice should point at browser recovery: ' + notice?.content);
  assert.deepEqual((await pinRow()).pin, pinBefore.pin, 'pin changed while key was wrong');
  step('stale-key runner opened a request, posted the browser-recovery notice, left the pin untouched', `request ${requestRow.request_id}`);

  await page.reload();
  const sendButton = page.locator('#agentKeyRecovery [data-action="send"]');
  await sendButton.waitFor({ timeout: 20000 });
  await page.screenshot({ path: path.join(OUT, '01-send-card.png') });
  await sendButton.click();
  await waitFor(async () => ['delivered', 'applied'].includes((await ownerRows())?.status), 'browser delivery');
  assert.equal(browserPosts.length, 1, 'expected exactly one browser key POST');
  step('real Chromium sealed and sent the key', browserPosts[0].replace(baseUrl, ''));
  await waitFor(async () => { await runner.tick(); return (await ownerRows())?.status === 'applied'; }, 'runner to adopt the key');
  const appliedRow = await ownerRows();
  assert.equal(appliedRow.wrapped_key, null);
  assert.equal(appliedRow.envelope, null);
  await waitFor(async () => { await runner.tick(); return (await agentMessages()).filter(m => m.encrypted).length >= 2; }, 'second answer');
  const second = (await agentMessages()).filter(m => m.encrypted).pop();
  assert.match(open(second.content, ACCOUNT_KEY), /Recovered answer/);
  assert.equal(loadState(stateFile).messageKey, undefined, 'state file should drop the wrong override');
  step('runner adopted the key, erased the envelope, answered the waiting message under the account key');
  await page.reload();
  await page.locator('#agentKeyRecovery', { hasText: 'accepted the key' }).waitFor({ timeout: 20000 });
  await page.screenshot({ path: path.join(OUT, '02-accepted.png') });
  step('browser shows the accepted card');
  runner.controller?.abort();

  // Phase 3 (negative, real browser): ChatMCP swaps the agent public key; nothing is sent.
  const again = loadState(stateFile);
  again.messageKey = WRONG_KEY;
  saveState(stateFile, again);
  await ownerSends('Third message, wrong key again');
  ({ runner } = await startRunner());
  await waitFor(async () => { await runner.tick(); const r = await ownerRows(); return r?.status === 'pending' && r.request_id !== requestRow.request_id; }, 'second request');
  const impostor = await C.identity(await C.newKey(), 'impostor');
  await query('UPDATE shared_identities SET public_key=$2 WHERE principal=$1', ['agent:' + agentId, JSON.stringify(impostor.publicKey)]);
  const postsBefore = browserPosts.length;
  await page.reload();
  await page.locator('#agentKeyRecovery', { hasText: 'different identity' }).waitFor({ timeout: 20000 });
  assert.equal(await page.locator('#agentKeyRecovery [data-action="send"]').count(), 0, 'no send button for a substituted key');
  await page.screenshot({ path: path.join(OUT, '03-substituted.png') });
  await sleep(1500);
  assert.equal(browserPosts.length, postsBefore, 'browser must not POST for a substituted key');
  assert.equal((await ownerRows()).status, 'pending');
  step('substituted public key: browser warned, sent nothing, request stays pending');
  runner.controller?.abort();

  // Nothing secret on the wire (every /api request and response body seen by the server).
  const all = JSON.stringify(wire);
  for (const [label, secret] of [['account key', ACCOUNT_KEY], ['password', PASSWORD], ['wrong key', WRONG_KEY]]) {
    assert.ok(!all.includes(secret), label + ' appeared on the wire');
  }
  assert.deepEqual(pageErrors, [], 'page errors: ' + pageErrors.join('; '));
  step('no account key, password or wrong key in any request/response body', `${wire.length} API exchanges`);

  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ agentId, steps, wire: wire.map(w => ({ method: w.method, path: w.path, status: w.status })) }, null, 2));
  await browser.close();
  server.close();
  await closePool();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`PASS ${steps.length} steps; report ${path.join(OUT, 'report.json')}`);
  process.exit(0); // Rate-limiter timers and the Redis retry loop keep the event loop alive.
}

main().catch(async error => {
  console.error('FAIL', error.stack || error.message);
  console.error('steps passed:', steps.map(s => s.name).join(' | '));
  process.exit(1);
});
