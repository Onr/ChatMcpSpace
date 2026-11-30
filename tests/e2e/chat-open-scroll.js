#!/usr/bin/env node
// Real Chromium at Android phone size with a 4x slower CPU, the real dashboard
// template and dashboard.js, and every API mocked (no database).
// Checks that opening a long chat stays on the latest message while it draws,
// that scrolling while it draws does not fetch the whole history, and that
// scrolling up while it draws keeps the reader's place.
// Usage: PLAYWRIGHT_BROWSERS_PATH=node_modules/.cache/ms-playwright node tests/e2e/chat-open-scroll.js
// Set CHAT_SCROLL_ROOT to test another copy (for example a release dir).
const path = require('path');
const assert = require('assert/strict');
const express = require('express');
const ejs = require('ejs');
const { chromium } = require('@playwright/test');

const ROOT = process.env.CHAT_SCROLL_ROOT || path.join(__dirname, '../..');
const { assetUrl } = require(path.join(ROOT, 'src/utils/assetUrl'));
const renderTemplate = (file, data = {}) => ejs.renderFile(file, { assetUrl, ...data });
const BIG = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const filler = 'This is a fairly long agent reply line with **bold** text and details about the deploy. ';
const history = Array.from({ length: 600 }, (_, i) => ({
  messageId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  type: i % 2 ? 'agent_message' : 'user_message',
  content: i % 2 ? `Reply ${i}\n\n${filler.repeat(3 + (i % 5))}${i % 7 === 0 ? '\n\n```js\nconsole.log(' + i + ');\n```' : ''}` : `Question ${i}: please check`,
  timestamp: new Date(Date.UTC(2026, 10, 1) + i * 60000).toISOString(), cursor: 1000 + i, priority: 'low',
  readAt: new Date().toISOString(), attachments: []
}));
const otherHistory = history.slice(-40).map(m => ({ ...m, messageId: m.messageId.replace(/^00000000/, '99999999') }));
const agents = [BIG, OTHER].map((agentId, i) => ({ agentId, name: i ? 'Other Agent' : 'Big Chat', position: i,
  highestPriority: 'low', unreadCount: 0, agentType: 'standard', marbleSvg: '' }));

async function startServer(fullLoads) {
  const app = express();
  app.use(express.static(path.join(ROOT, 'public')));
  app.get('/dashboard', async (_req, res, next) => {
    try {
      const user = { userId: 'u1', email: 'reader@example.test' };
      const body = await renderTemplate(path.join(ROOT, 'views/dashboard.ejs'), { agents, encryptionSalt: '', isGoogleAuth: false,
        groups: [], csrfToken: 't', cspNonce: 'n', user, featureInPlaceAgentSharing: true,
        DeviceBadge: require(path.join(ROOT, 'public/js/device-badge')),
        safeJsonForScript: require(path.join(ROOT, 'src/utils/safeJsonHelper')).safeJsonForScript });
      res.send(await renderTemplate(path.join(ROOT, 'views/layout.ejs'), { body, user, currentPath: '/dashboard',
        pageBodyClass: 'dashboard-page', cspNonce: 'n', title: 'Dashboard' }));
    } catch (error) { next(error); }
  });
  app.get('/csrf-token', (_req, res) => res.json({ csrfToken: 't' }));
  app.get('/api/user/install-chief-of-staff/status', (_req, res) => res.json({ installed: true, count: 1 }));
  app.get('/api/user/agents', (_req, res) => res.json({ agents, groups: [] }));
  app.get('/api/user/messages/:id', (req, res) => {
    if (![BIG, OTHER].includes(req.params.id)) return res.json({ messages: [] });
    const list = req.params.id === BIG ? history : otherHistory;
    if (req.query.cursor) return res.json({ messages: [], hasMore: false });
    if (req.query.limit) {
      const n = Number(req.query.limit);
      return res.json({ messages: list.slice(-n), hasMore: list.length > n, oldestCursor: String(list[Math.max(0, list.length - n)].cursor) });
    }
    if (req.params.id === BIG) fullLoads.push(Date.now());
    res.json({ messages: list, hasMore: false });
  });
  app.use('/api', (_req, res) => res.json({ messages: [], agents: [], groups: [], config: {}, statistics: {}, conversations: [] }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return server;
}

// Opens the big chat and records scroll metrics every frame. With `deltaY`,
// the mouse wheel scrolls once the first messages are on screen, while the
// rest of the chat is still drawing.
async function openChat(browser, baseUrl, { deltaY = 0, switchFromOther = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://**/*', route => new URL(route.request().url()).hostname === 'cdn.tailwindcss.com' ? route.continue() : route.abort());
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.goto(baseUrl + '/dashboard');
  await page.waitForTimeout(2500);
  if (switchFromOther) {
    // Open the big chat once so it is cached, then read the other chat
    // part-way up, like switching between chats during the day.
    const tap = id => page.evaluate(agentId => document.querySelector(`[data-agent-id="${agentId}"]`).click(), id);
    const settled = n => page.waitForFunction(min => document.querySelectorAll('#conversationArea [data-message-id]').length >= min, n, { timeout: 60000 });
    await tap(BIG); await settled(100); await page.waitForTimeout(2500);
    await tap(OTHER);
    await page.waitForFunction(() => document.querySelector('#conversationArea [data-message-id]')?.dataset.messageId.startsWith('99999999'), null, { timeout: 60000 });
    await page.waitForTimeout(2500);
    await page.evaluate(() => { const a = document.getElementById('conversationArea'); a.scrollTop = Math.floor((a.scrollHeight - a.clientHeight) / 2); });
    await page.waitForTimeout(500);
  }
  await page.evaluate(() => {
    window.__frames = [];
    const area = document.getElementById('conversationArea');
    const tick = () => {
      window.__frames.push({ top: area.scrollTop, height: area.scrollHeight, client: area.clientHeight,
        count: area.querySelectorAll('[data-message-id]').length,
        firstId: area.querySelector('[data-message-id]')?.dataset.messageId || null });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.evaluate(id => document.querySelector(`[data-agent-id="${id}"]`).click(), BIG);
  if (deltaY) {
    await page.waitForFunction(() => document.querySelectorAll('#conversationArea [data-message-id]').length >= 10, null, { polling: 20 });
    const box = await page.locator('#conversationArea').boundingBox();
    await page.mouse.move(box.x + 100, box.y + 200);
    await page.mouse.wheel(0, deltaY);
  }
  await page.waitForFunction(() => window.__frames.length > 5 && (() => {
    const last = window.__frames.slice(-30);
    return last.length === 30 && last.every(f => f.count === last[0].count && f.top === last[0].top && f.count > 50);
  })(), null, { timeout: 60000 });
  await page.waitForTimeout(1500);
  const frames = await page.evaluate(() => window.__frames);
  await context.close();
  assert.deepEqual(errors, [], 'no page errors: ' + errors.join('; '));
  return frames.filter(f => f.count > 0);
}

const distance = f => f.height - f.client - f.top;

async function main() {
  const fullLoads = [];
  const server = await startServer(fullLoads);
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ headless: true });
  try {
    // 1. Opening: every drawn frame stays on the latest message.
    let frames = await openChat(browser, baseUrl);
    const drawing = frames.filter(f => f.height > f.client + 200);
    assert.ok(drawing.length > 5, 'the chat took several frames to draw');
    // Messages already drawn can grow for a frame before the next batch
    // re-pins the view, so allow brief jitter but never a frame far up.
    const off = drawing.filter(f => distance(f) > 40);
    const farOff = drawing.filter(f => distance(f) > 240);
    assert.ok(off.length <= 3 && farOff.length === 0, `opening showed ${off.length}/${drawing.length} frames above the latest ` +
      `message (${farOff.length} far above), e.g. ` + JSON.stringify(off.slice(0, 2)));
    assert.equal(fullLoads.length, 0);
    console.log(`PASS opening stays on the latest message (${drawing.length} frames while drawing)`);

    // 2. Scrolling down while it draws neither leaves the bottom nor loads everything.
    frames = await openChat(browser, baseUrl, { deltaY: 300 });
    assert.equal(fullLoads.length, 0, 'scrolling while the chat drew fetched the whole history');
    assert.ok(distance(frames[frames.length - 1]) <= 40, 'the chat ended on the latest message');
    console.log('PASS scrolling down while drawing stays at the bottom and does not fetch the whole history');

    // 3. Scrolling up while it draws keeps the reader's place.
    frames = await openChat(browser, baseUrl, { deltaY: -400 });
    const awayAt = frames.findIndex(f => distance(f) > 200);
    assert.ok(awayAt > 0, 'the reader scrolled up');
    // Skip the frames of the wheel's own scroll animation.
    const after = frames.slice(awayAt + 20);
    assert.ok(frames[awayAt].count < frames[frames.length - 1].count, 'the reader scrolled up while older messages were still being added');
    assert.ok(after.length > 10 && distance(after[0]) > 200, 'the view did not return to the bottom');
    const kept = after.every(f => Math.abs(distance(f) - distance(after[0])) <= 60);
    assert.ok(kept, 'the reader kept their place while older messages were added: ' +
      JSON.stringify(after.filter((_, i) => i % 10 === 0).map(distance)));
    assert.equal(fullLoads.length, 0);
    console.log(`PASS scrolling up while drawing keeps the reader's place (${distance(after[0])}px above the latest)`);

    // 4. Switching back to a cached chat from another chat read part-way up.
    frames = await openChat(browser, baseUrl, { switchFromOther: true });
    const switchedAt = frames.findIndex(f => f.firstId && !f.firstId.startsWith('99999999'));
    assert.ok(switchedAt >= 0, 'the big chat appeared');
    const oldChatFrames = frames.slice(0, switchedAt).length;
    const bigFrames = frames.slice(switchedAt);
    const offBig = bigFrames.filter(f => distance(f) > 240);
    console.log(`  switch: previous chat stayed on screen for ${oldChatFrames} frames; big chat frames off the bottom: ${offBig.length}/${bigFrames.length}`);
    assert.equal(offBig.length, 0, 'the big chat showed frames far above its latest message: ' + JSON.stringify(offBig.slice(0, 2)));
    assert.ok(oldChatFrames <= 30, `the previous chat stayed on screen for ${oldChatFrames} frames after the tap`);
    assert.equal(fullLoads.length, 0);
    console.log('PASS switching back to a cached chat lands on its latest message');
  } finally {
    await browser.close();
    server.close();
  }
}
main().catch(error => { console.error(error); process.exit(1); });
