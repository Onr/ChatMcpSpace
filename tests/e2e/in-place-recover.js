#!/usr/bin/env node
// Disposable database + real Chromium + the real dashboard template, sharing
// routes and crypto. Checks that "Recover shared encryption access" works on
// the dashboard, including old /shared#recover links that redirect there.
// No production data, no provider calls.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert/strict');
const express = require('express');
const session = require('express-session');
const ejs = require('ejs');
const { Pool } = require('pg');
const { chromium } = require('@playwright/test');
const C = require('../../public/js/shared-crypto');
const { assetUrl } = require('../../src/utils/assetUrl');
const { seedUser } = require('../utils/pgMemTestUtils');

const renderTemplate = (file, data = {}) => ejs.renderFile(file, { assetUrl, ...data });
const MIGRATIONS = ['037_add_scheduled_user_messages.sql', '042_add_shared_conversations.sql',
  '043_add_agent_devices_and_share_grants.sql', '044_add_shared_task_context.sql',
  '045_add_guest_principals_and_membership.sql', '046_add_message_run_overrides.sql',
  '047_add_guest_separate_rooms.sql', '048_enforce_guest_room_relationships.sql',
  '049_retain_guest_history_attribution.sql', '050_bind_guest_request_revisions.sql',
  '051_retain_shared_task_attempts.sql', '052_bound_guest_file_storage.sql',
  '053_bind_shared_action_approvals.sql', '054_add_agent_chat_threads.sql',
  '055_add_shared_history_imports.sql', '056_add_conversation_invitations.sql',
  '057_add_shared_message_recipients.sql', '058_add_shared_agent_read_receipts.sql',
  '064_add_sharing_switch.sql', '065_guest_approval_and_limits.sql',
  '066_guest_link_requests.sql', '070_guest_link_keys.sql'];

async function main() {
  if (!process.env.SHARED_TEST_DATABASE_URL) throw new Error('Provide a disposable SHARED_TEST_DATABASE_URL');
  const schema = 'recover_e2e_' + crypto.randomUUID().replace(/-/g, '');
  const admin = new Pool({ connectionString: process.env.SHARED_TEST_DATABASE_URL });
  await admin.query('CREATE SCHEMA ' + schema);
  const pool = new Pool({ connectionString: process.env.SHARED_TEST_DATABASE_URL, options: '-c search_path=' + schema });
  const query = (sql, args) => pool.query(sql, args);
  let server, browser;
  try {
    await query(fs.readFileSync(path.join(__dirname, '../../src/db/schema.sql'), 'utf8'));
    for (const file of MIGRATIONS) await query(fs.readFileSync(path.join(__dirname, '../../src/db/migrations', file), 'utf8'));
    const dbPath = require.resolve('../../src/db/connection');
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { query, getClient: () => pool.connect() } };
    process.env.FEATURE_SHARED_CONVERSATIONS = 'true';
    process.env.FEATURE_IN_PLACE_AGENT_SHARING = 'true';
    const alice = await seedUser(query, { email: 'alice@example.test' });
    const agentId = crypto.randomUUID();
    await query("INSERT INTO agents(agent_id,user_id,agent_name,position) VALUES($1,$2,'Design Agent',0)", [agentId, alice.userId]);

    // Alice's sharing key was sealed with a key this browser does not have,
    // like a key made in another browser.
    const principal = `user:${alice.userId}`;
    const s = require('../../src/shared/service');
    const otherKey = await crypto.webcrypto.subtle.importKey('raw', crypto.randomBytes(32), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const elsewhere = await C.identity(otherKey, principal);
    await s.registerIdentity(principal, { ...elsewhere, displayName: 'Alice' });
    const before = (await s.identity(principal)).public_key;

    const { users } = require('../../src/shared/routes');
    const { csrfProtection, validateCsrfToken } = require('../../src/middleware/csrfMiddleware');
    const { attachUserFromSession } = require('../../src/middleware/authMiddleware');
    const app = express();
    app.use(express.json());
    app.use(session({ secret: 'isolated-recover-test', resave: false, saveUninitialized: false }));
    app.use(express.static(path.join(__dirname, '../../public')));
    app.get('/csrf-token', csrfProtection, (req, res) => res.json({ csrfToken: req.session.csrfToken }));
    app.get('/login', (req, res) => { req.session.userId = alice.userId; req.session.email = alice.email; res.redirect('/dashboard'); });
    // Production: /shared redirects to the dashboard while in-place sharing is on.
    app.get('/shared', (req, res) => res.redirect(302, '/dashboard'));
    app.get('/dashboard', csrfProtection, async (req, res, next) => {
      try {
        const user = { userId: alice.userId, email: alice.email };
        const body = await renderTemplate(path.join(__dirname, '../../views/dashboard.ejs'), {
          agents: [{ agentId, name: 'Design Agent', position: 0, highestPriority: 'low', unreadCount: 0, marbleSvg: '' }],
          encryptionSalt: '', isGoogleAuth: false, groups: [], csrfToken: res.locals.csrfToken, cspNonce: 'fixture', user,
          featureInPlaceAgentSharing: true, DeviceBadge: require('../../public/js/device-badge'),
          safeJsonForScript: require('../../src/utils/safeJsonHelper').safeJsonForScript
        });
        res.send(await renderTemplate(path.join(__dirname, '../../views/layout.ejs'), {
          body, user, currentPath: '/dashboard', pageBodyClass: 'dashboard-page', cspNonce: 'fixture', title: 'Dashboard'
        }));
      } catch (e) { next(e); }
    });
    app.get('/api/user/install-chief-of-staff/status', (_req, res) => res.json({ installed: true, count: 1 }));
    app.get('/api/user/agents', (_req, res) => res.json({ agents: [{ agentId, name: 'Design Agent', position: 0, highestPriority: 'low', unreadCount: 0, agentType: 'standard' }], groups: [] }));
    app.use('/api/user/shared', csrfProtection, validateCsrfToken, attachUserFromSession, users);
    app.use('/api/user/chat-threads', csrfProtection, validateCsrfToken, attachUserFromSession, require('../../src/shared/chatThreadRoutes'));
    app.use('/api', (_req, res) => res.json({ messages: [], agents: [], groups: [], config: {}, statistics: {} }));
    app.use((e, _req, res, _next) => res.status(e.status || 500).json({ error: { message: e.message } }));
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const baseUrl = 'http://127.0.0.1:' + server.address().port;

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const password = crypto.randomBytes(32).toString('base64');
    await context.addInitScript(k => localStorage.setItem('encryptionKey', k), password);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://**/*', route => new URL(route.request().url()).hostname === 'cdn.tailwindcss.com' ? route.continue() : route.abort());
    const recoverPosts = [];
    page.on('request', request => { if (request.url().endsWith('/api/user/shared/identity/recover')) recoverPosts.push(request.method()); });
    const dialogs = [];
    page.on('dialog', dialog => { dialogs.push(dialog.message()); return dialog.accept(); });
    await page.goto(baseUrl + '/login');

    // (b) An old /shared#recover link lands on the dashboard with the button shown.
    await page.goto(baseUrl + '/shared#recover');
    await page.waitForSelector('#sharingAccessNotice:not([hidden]) button[data-sharing-recover]', { timeout: 10000 });
    assert.equal(new URL(page.url()).pathname, '/dashboard');
    assert.equal(new URL(page.url()).hash, '', 'the #recover part is cleared so a reload does not repeat it');
    await page.waitForTimeout(1500);
    assert.equal(await page.isVisible('#sharingAccessNotice button[data-sharing-recover]'), true, 'key upkeep left the button on screen');
    assert.deepEqual(recoverPosts, [], 'the link alone changes nothing');
    assert.deepEqual(dialogs, []);
    console.log('PASS /shared#recover -> dashboard shows the Recover button');

    // (a) The real error from opening the key, shown in the Share dialog.
    await page.goto(baseUrl + '/dashboard');
    const message = await page.evaluate(async () => {
      try { await window.InPlaceChat.ensureIdentity(); return 'no error'; }
      catch (error) {
        const dialog = document.getElementById('shareExistingChatDialog');
        dialog.classList.remove('hidden'); dialog.classList.add('flex');
        document.getElementById('shareExistingChatStatus').textContent = error.message;
        return error.message;
      }
    });
    console.log('Error shown:', message);
    assert.match(message, /Recover shared encryption access/);
    const button = page.locator('#shareExistingChatStatus button[data-sharing-recover]');
    await button.waitFor({ timeout: 5000 });
    await button.click();
    await page.waitForFunction(() => /Done\.|did not finish/.test(document.getElementById('shareExistingChatStatus').textContent), null, { timeout: 15000 });
    const outcome = await page.textContent('#shareExistingChatStatus');
    console.log('Outcome:', outcome);
    assert.match(outcome, /^Done\. Your new sharing key works in any browser/);
    assert.equal(dialogs.length, 1, 'exactly one confirmation');
    assert.match(dialogs[0], /This cannot be undone/);
    assert.deepEqual(recoverPosts, ['POST']);
    const after = (await s.identity(principal));
    assert.notDeepEqual(after.public_key, before, 'the server holds the new key');
    // The new key opens with this browser's password.
    const reopened = await page.evaluate(async () => { try { await window.InPlaceChat.ensureIdentity(); return 'ok'; } catch (e) { return e.message; } });
    assert.equal(reopened, 'ok');
    assert.deepEqual(errors, [], 'no page errors: ' + errors.join('; '));
    console.log('PASS Recover button in the Share dialog makes a new key that this browser opens');
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await pool.end().catch(() => {});
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE').catch(() => {});
    await admin.end().catch(() => {});
  }
}
main().catch(error => { console.error(error); process.exit(1); });
