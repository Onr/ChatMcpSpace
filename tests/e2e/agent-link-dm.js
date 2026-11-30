#!/usr/bin/env node
// Real Chromium, the real dashboard template, dashboard.js and encryption.js,
// with every API mocked (no database). Messages and a file between this agent
// and another account's agent are sealed by the real agent runner code with
// GROUP_PASSWORD/GROUP_SALT. The owner never types that password: their agent
// hands the key over sealed with the owner's own message key. Checks the
// locked notice offers nothing to type, then that both directions and the
// file open by themselves once the agent has handed over its key.
// Usage: PLAYWRIGHT_BROWSERS_PATH=node_modules/.cache/ms-playwright node tests/e2e/agent-link-dm.js
// Set AGENT_LINK_ROOT to test another copy (for example a release dir).
const path = require('path');
const crypto = require('crypto');
const assert = require('assert/strict');
const express = require('express');
const ejs = require('ejs');
const { chromium } = require('@playwright/test');

const ROOT = process.env.AGENT_LINK_ROOT || path.join(__dirname, '../..');
const { assetUrl } = require(path.join(ROOT, 'src/utils/assetUrl'));
const { Bridge, seal, linkKeyFingerprint } = require(path.join(ROOT, 'scripts/external-agent-bridge'));
const renderTemplate = (file, data = {}) => ejs.renderFile(file, { assetUrl, ...data });
const AGENT = '11111111-1111-4111-8111-111111111111';
const PEER = '33333333-3333-4333-8333-333333333333';
const FILE_ID = '44444444-4444-4444-8444-444444444444';
const SALT_ACCOUNT = crypto.randomBytes(32).toString('base64');
const OWNER_KEY = crypto.randomBytes(32).toString('base64'); // What the browser already holds.
const PASSWORD = 'test-group-password', SALT = crypto.randomBytes(16).toString('base64');
const groupKey = new Bridge({ key: crypto.randomBytes(32).toString('base64') }, { groupPassword: PASSWORD, groupSalt: SALT }).groupKey;
const at = i => new Date(Date.UTC(2026, 10, 29, 12, i)).toISOString();
// A 1x1 PNG, encrypted for the peer the way the runner uploads it.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const fileIv = crypto.randomBytes(12);
const fileCipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(groupKey, 'base64'), fileIv);
const fileBody = Buffer.concat([fileCipher.update(PNG), fileCipher.final()]);
const fileTag = fileCipher.getAuthTag();
const messages = [
  { messageId: 'aaaaaaaa-0000-4000-8000-000000000001', type: 'user_message', content: 'Ask the peer for the image', timestamp: at(0), cursor: 1, attachments: [] },
  { messageId: 'aaaaaaaa-0000-4000-8000-000000000002', type: 'agent_dm_sent', otherAgent: 'peer-desk', otherAgentId: PEER,
    content: seal('Please send the exact error from 07:35 UTC.', groupKey), encrypted: true, encryptionScope: 'shared_dm_password', timestamp: at(1), cursor: 2, attachments: [] },
  { messageId: 'aaaaaaaa-0000-4000-8000-000000000003', type: 'agent_dm_received', otherAgent: 'peer-desk', otherAgentId: PEER,
    content: seal(JSON.stringify({ type: 'chatmcpspace.bridge_reply.v1', inReplyTo: 'x', content: 'The error was ENOENT on images/photo.jpg' }), groupKey),
    encrypted: true, encryptionScope: 'shared_dm_password', timestamp: at(2), cursor: 3,
    attachments: [{ attachmentId: FILE_ID, contentType: 'image/png', fileName: 'photo.png', sizeBytes: fileBody.length, encrypted: true,
      encryption: { alg: 'AES-GCM', ivBase64: fileIv.toString('base64'), tagBase64: fileTag.toString('base64') }, downloadUrl: `/api/user/attachments/${FILE_ID}` }] }
];
const agents = [{ agentId: AGENT, name: 'AgentsMCPspace', position: 0, highestPriority: 'low', unreadCount: 0, agentType: 'standard', marbleSvg: '' }];
// Filled once "the agent restarts" and hands over its key.
const linkKeys = [];

async function startServer(requests, identity) {
  const app = express();
  app.use((req, _res, next) => { requests.push(req.originalUrl + ' ' + JSON.stringify(req.headers)); next(); });
  app.use(express.static(path.join(ROOT, 'public')));
  app.get('/dashboard', async (_req, res, next) => {
    try {
      const user = { userId: 'u1', email: 'reader@example.test' };
      const body = await renderTemplate(path.join(ROOT, 'views/dashboard.ejs'), { agents, encryptionSalt: SALT_ACCOUNT, isGoogleAuth: false,
        groups: [], csrfToken: 't', cspNonce: 'n', user, featureInPlaceAgentSharing: true,
        DeviceBadge: require(path.join(ROOT, 'public/js/device-badge')),
        safeJsonForScript: require(path.join(ROOT, 'src/utils/safeJsonHelper')).safeJsonForScript });
      res.send(await renderTemplate(path.join(ROOT, 'views/layout.ejs'), { body, user, currentPath: '/dashboard',
        pageBodyClass: 'dashboard-page', cspNonce: 'n', title: 'Dashboard' }));
    } catch (error) { next(error); }
  });
  app.get('/csrf-token', (_req, res) => res.json({ csrfToken: 't' }));
  app.get('/api/user/install-chief-of-staff/status', (_req, res) => res.json({ installed: true, count: 1 }));
  app.post('/api/user/chat-threads/resolve', (_req, res) => res.json({ agentId: AGENT, mode: 'private', role: 'owner' }));
  app.get('/api/user/agents', (_req, res) => res.json({ agents, groups: [] }));
  app.get('/api/user/messages/:id', (req, res) => {
    if (req.params.id !== AGENT || req.query.cursor || req.query.since) return res.json({ messages: [], hasMore: false });
    res.json({ messages: messages.map(m => ({ ...m })), hasMore: false });
  });
  app.get('/api/user/shared/identity', (_req, res) => res.json({ public_key: identity.publicKey, private_key: identity.privateKey }));
  app.get('/api/user/agent-link-keys', (_req, res) => res.json({ keys: linkKeys }));
  app.get(`/api/user/attachments/${FILE_ID}`, (_req, res) => res.type('application/octet-stream').send(fileBody));
  app.use('/api', (_req, res) => res.json({ messages: [], agents: [], groups: [], config: {}, statistics: {}, conversations: [] }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return server;
}

const text = page => page.evaluate(() => document.getElementById('conversationArea').textContent);
const openChat = async page => {
  await page.evaluate(id => document.querySelector(`[data-agent-id="${id}"]`).click(), AGENT);
  await page.waitForFunction(() => document.querySelectorAll('#conversationArea [data-message-type^="agent_dm"]').length === 2, null, { timeout: 30000 });
};

async function main() {
  process.env.FEATURE_SHARED_CONVERSATIONS = 'true';
  const requests = [];
  const C = require(path.join(ROOT, 'public/js/shared-crypto'));
  const secondOwnerKey = crypto.randomBytes(32).toString('base64');
  const identity = await C.identity(await C.aes(secondOwnerKey), 'user:u1');
  const server = await startServer(requests, identity);
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ headless: true });
  try {
    // AGENT_LINK_PHONE=1 runs at Android phone size.
    const context = await browser.newContext(process.env.AGENT_LINK_PHONE ? { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2.6 } : { viewport: { width: 1280, height: 900 } });
    // The owner is signed in with their normal message key; nothing else.
    await context.addInitScript(([salt, key]) => { localStorage.setItem('encryptionKey:' + salt, key); }, [SALT_ACCOUNT, OWNER_KEY]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://**/*', route => new URL(route.request().url()).hostname === 'cdn.tailwindcss.com' ? route.continue() : route.abort());
    await page.goto(baseUrl + '/dashboard');
    await page.waitForTimeout(2000);
    await openChat(page);

    let shown = await text(page);
    assert.equal((shown.match(/Message with another account's agent/g) || []).length, 2, 'both DMs show the locked notice: ' + shown);
    assert.match(shown, /opens by itself once your agent is updated and running/);
    assert.ok(!shown.includes('Set Password to Decrypt'), 'no account-password button for these');
    assert.equal(await page.locator('#conversationArea button:has-text("password")').count(), 0, 'nothing to type');
    assert.equal(await page.locator('[data-agent-link-unlock], #agentLinkPasswordModal').count(), 0, 'no agent-to-agent password prompt exists');
    console.log('PASS before the agent hands over its key: a clear notice with nothing to type');

    // The agent restarts and hands over its key, sealed with the owner's key.
    linkKeys.push({ agentId: AGENT, fingerprint: linkKeyFingerprint(groupKey), wrappedKey: seal(groupKey, OWNER_KEY) });
    // Let the dashboard's ordinary poll retry the existing placeholders.
    await page.clock.install();
    await page.clock.fastForward(31000);
    await page.evaluate(id => pollMessages(id), AGENT);
    await page.waitForFunction(() => document.getElementById('conversationArea').textContent.includes('ENOENT'), null, { timeout: 30000 });
    shown = await text(page);
    assert.ok(shown.includes('Please send the exact error from 07:35 UTC.'), 'sent DM readable: ' + shown);
    assert.ok(shown.includes('The error was ENOENT on images/photo.jpg'), 'received DM readable');
    assert.ok(!shown.includes("Message with another account's agent"));
    console.log('PASS both the sent and the received message open by themselves');

    const image = page.locator('#conversationArea [data-message-type="agent_dm_received"] img');
    await image.first().waitFor({ timeout: 30000 });
    const decoded = await image.first().evaluate(img => img.decode().then(() => [img.naturalWidth, img.src.startsWith('blob:')]).catch(error => String(error)));
    assert.deepEqual(decoded, [1, true], 'the file from the other agent shows as a real decrypted image');
    console.log('PASS the image the other account\'s agent sent shows in the chat');

    assert.ok(!requests.some(r => r.includes(PASSWORD) || r.includes(encodeURIComponent(SALT)) || r.includes(groupKey)), 'agent-to-agent key never sent by the browser');
    assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('agentLinkKey')).length), 0, 'the opened key is not stored');
    console.log('PASS the browser never sends or stores the agent-to-agent key');
    assert.deepEqual(errors, [], 'no page errors: ' + errors.join('; '));
    await context.close();

    // Another owner has a different account key and no agent-to-agent key.
    // Drive the real backfill code with a legacy outbound message.
    linkKeys.length = 0;
    const legacy = messages[2];
    const sender = new Bridge({ key: OWNER_KEY }, { groupPassword: PASSWORD, groupSalt: SALT });
    sender.api = async (_path, payload) => {
      if (!payload) return { messages: [{ id: legacy.messageId, content: legacy.content, publicKey: identity.publicKey }] };
      legacy.ownerCopy = { ciphertext: payload.ciphertext, wrappedKey: payload.wrappedKey };
      return { stored: true };
    };
    await sender.publishRecipientCopies();
    const second = await browser.newContext();
    await second.addInitScript(([salt, key]) => localStorage.setItem('encryptionKey:' + salt, key), [SALT_ACCOUNT, secondOwnerKey]);
    const recipientPage = await second.newPage();
    await recipientPage.route('https://**/*', route => route.abort());
    await recipientPage.goto(baseUrl + '/dashboard');
    await openChat(recipientPage);
    assert.ok((await text(recipientPage)).includes('The error was ENOENT'), 'recipient reads the retained text with only their own account key');
    assert.ok(!(await text(recipientPage)).includes('Please send the exact error'), 'other ciphertext still needs its own key');
    console.log('PASS recipient reads the old message even without a matching agent-to-agent key');
    await second.close();
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(error => { console.error('FAIL', error.message); process.exit(1); });
