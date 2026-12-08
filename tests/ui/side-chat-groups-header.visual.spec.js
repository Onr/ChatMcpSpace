// Feedback 2026-12-07: the side-chat "+" covered messages once the chats were
// scrolled, the council header actions ran past the panel edge, and groups
// could not be renamed from the dashboard.
const { test, expect } = require('@playwright/test');
const express = require('express');
const ejs = require('ejs');
const path = require('path');
const root = path.join(__dirname, '../..');
const { assetUrl } = require(path.join(root, 'src/utils/assetUrl'));
const DeviceBadge = require(path.join(root, 'public/js/device-badge'));
const { safeJsonForScript } = require(path.join(root, 'src/utils/safeJsonHelper'));
const agents = ['main-agent', 'a2-project', 'ultrasound-project', 'notes'].map((name, i) => ({ agentId: `00000000-0000-4000-8000-00000000000${i}`, name,
  agentType: 'standard', position: i + 1, highestPriority: 'low', lastMessagePriority: 'low', unreadCount: 0, marbleSvg: '' }));
const TEAM = '11111111-1111-4111-8111-111111111111';
const longText = Array.from({ length: 12 }, (_, i) => `Paragraph ${i}: the next ready item is the channel-data dump stage.`).join('\n\n');
let server, origin, groups, putBodies;
test.beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(root, 'public')));
  app.get('/dashboard', async (_req, res) => {
    const locals = { agents, groups, encryptionSalt: '', isGoogleAuth: false, csrfToken: 'fixture', cspNonce: 'fixture',
      assetUrl, DeviceBadge, safeJsonForScript, currentPath: '/dashboard', user: { userId: 'fixture', email: 'fixture@example.test' } };
    const body = await ejs.renderFile(path.join(root, 'views/dashboard.ejs'), locals);
    res.send(await ejs.renderFile(path.join(root, 'views/layout.ejs'), { ...locals, body }));
  });
  app.get('/api/user/agents', (_req, res) => res.json({ agents, groups }));
  app.put('/api/user/groups/:groupId', (req, res) => {
    putBodies.push({ id: req.params.groupId, ...req.body });
    const group = groups.find(g => g.groupId === req.params.groupId);
    Object.assign(group, { groupName: req.body.name, description: req.body.description });
    res.json({ group });
  });
  app.get('/api/user/messages/:agentId', (req, res) => res.json({ messages: [
    { messageId: `m1-${req.params.agentId}`, content: longText, timestamp: new Date().toISOString(), senderType: 'agent', priority: 'low' }
  ], hasMore: false }));
  app.get('/dashboard/config', (_req, res) => res.json({}));
  app.use('/api', (_req, res) => res.json([]));
  server = await new Promise(resolve => { const l = app.listen(0, '127.0.0.1', () => resolve(l)); });
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.beforeEach(() => {
  putBodies = [];
  groups = [{ groupId: TEAM, groupName: 'Team', description: 'Main team', memberIds: [agents[1].agentId] },
    { groupId: '22222222-2222-4222-8222-222222222222', groupName: 'Scans', description: '', memberIds: [agents[2].agentId] }];
});
test.afterAll(async () => { if (server) { server.closeAllConnections(); await new Promise(r => server.close(r)); } });

async function openDashboard(browser, width) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  await page.route('https://fonts.googleapis.com/**', r => r.abort());
  await page.route('https://fonts.gstatic.com/**', r => r.abort());
  await page.addInitScript(() => localStorage.setItem('cos_modal_dismissed_at', new Date().toISOString()));
  await page.goto(origin + '/dashboard', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.dashboardReady);
  const later = page.getByRole('button', { name: 'Maybe later', exact: true });
  if (await later.isVisible()) await later.click();
  await page.locator('#agentListScroll .agent-list-item').first().click();
  return { context, page };
}

const headerOverflow = page => page.evaluate(() => {
  const panel = document.querySelector('.council-chamber').getBoundingClientRect();
  return [...document.querySelectorAll('#councilHeaderActions > *')]
    .filter(el => getComputedStyle(el).display !== 'none')
    .map(el => ({ name: el.textContent.trim(), gap: Math.round(panel.right - el.getBoundingClientRect().right), height: Math.round(el.getBoundingClientRect().height) }));
});

for (const width of [1280, 1600, 1920]) {
  test(`side-chat + never covers a chat and header actions stay inside at ${width}px`, async ({ browser }) => {
    test.setTimeout(60000);
    const { context, page } = await openDashboard(browser, width);
    await page.evaluate(a => { window.MultiChatManager.openSidePanel(a[1].agentId, a[1].name); window.MultiChatManager.openSidePanel(a[2].agentId, a[2].name); }, agents);
    await expect(page.locator('#multiChatContainer > .chat-tile[data-agent-id]')).toHaveCount(2);
    await expect(page.locator('#sideChatAddBtn')).toBeVisible();
    for (const pos of [0, 0.5, 1]) {
      const covers = await page.evaluate(pos => {
        const c = document.getElementById('multiChatContainer');
        c.scrollLeft = (c.scrollWidth - c.clientWidth) * pos;
        const a = document.getElementById('sideChatAddBtn').getBoundingClientRect();
        return [...c.querySelectorAll(':scope > .chat-tile')].some(t => { const b = t.getBoundingClientRect(); return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top; });
      }, pos);
      expect(covers, `scroll ${pos}`).toBe(false);
    }
    await page.locator('#sideChatAddBtn').click();
    const picker = await page.locator('#sideChatPicker').boundingBox();
    expect(picker.x).toBeGreaterThanOrEqual(0);
    expect(picker.x + picker.width).toBeLessThanOrEqual(width);
    for (const action of await headerOverflow(page)) {
      expect(action.gap, action.name).toBeGreaterThanOrEqual(8);
      expect(action.height, action.name).toBeLessThanOrEqual(36);
    }
    await expect(page.locator('#voiceToggle')).toHaveAttribute('title', /Voice (On|Off)/);
    await context.close();
  });
}

test('Manage Groups renames a group and its Delete opens the confirm for that group', async ({ browser }) => {
  test.setTimeout(60000);
  const { context, page } = await openDashboard(browser, 1440);
  await page.locator('#groupManagementFab').click();
  await expect(page.locator('#groupManagementMenu')).toContainText('Manage Groups');
  await expect(page.locator('#groupMenuDeleteGroupBtn')).toHaveCount(0);
  await page.locator('#groupMenuManageMembersBtn').click();
  await expect(page.locator('#editGroupMembersTitle')).toHaveText('Manage Groups');
  await expect(page.locator('#manageGroupNameInput')).toHaveValue('Team');
  await expect(page.locator('#manageGroupDescInput')).toHaveValue('Main team');
  await page.locator('#manageGroupNameInput').fill('Core team');
  await page.locator('#editGroupMembersConfirmBtn').click();
  await expect(page.locator('#editGroupMembersModal')).toBeHidden();
  expect(putBodies).toEqual([{ id: TEAM, name: 'Core team', description: 'Main team' }]);

  await page.locator('#groupManagementFab').click();
  await page.locator('#groupMenuManageMembersBtn').click();
  await expect(page.locator('#manageGroupSelect option').first()).toHaveText('Core team');
  await page.locator('#manageGroupNameInput').fill('   ');
  await page.locator('#editGroupMembersConfirmBtn').click();
  await expect(page.locator('#editGroupMembersModal')).toBeVisible();
  expect(putBodies).toHaveLength(1);

  await page.locator('#manageGroupSelect').selectOption('22222222-2222-4222-8222-222222222222');
  await expect(page.locator('#manageGroupNameInput')).toHaveValue('Scans');
  await page.locator('#manageGroupDeleteBtn').click();
  await expect(page.locator('#editGroupMembersModal')).toBeHidden();
  await expect(page.locator('#deleteGroupModal')).toBeVisible();
  await expect(page.locator('#deleteGroupSelect')).toHaveValue('22222222-2222-4222-8222-222222222222');
  await context.close();
});

// Feedback 2026-12-07 10:33: the dashboard window scrolled a little for no
// reason, and the wheel over the bar under the side chats moved the page
// instead of scrolling the chats sideways.
test('dashboard fits the window and the wheel under side chats scrolls them sideways', async ({ browser }) => {
  test.setTimeout(60000);
  for (const [width, height] of [[1024, 700], [1366, 657], [1920, 969]]) {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    await page.route('https://fonts.googleapis.com/**', r => r.abort());
    await page.route('https://fonts.gstatic.com/**', r => r.abort());
    await page.addInitScript(() => localStorage.setItem('cos_modal_dismissed_at', new Date().toISOString()));
    await page.goto(origin + '/dashboard', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.dashboardReady);
    // Measure right away: the scrollbar must not flash while the page fades in.
    const extra = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
    expect(extra, `${width}x${height}`).toBeLessThanOrEqual(0);
    await context.close();
  }

  const { context, page } = await openDashboard(browser, 1280);
  await page.evaluate(a => { for (const x of a.slice(1)) window.MultiChatManager.openSidePanel(x.agentId, x.name); }, agents);
  await expect(page.locator('#multiChatContainer > .chat-tile[data-agent-id]')).toHaveCount(3);
  const state = () => page.evaluate(() => ({ left: document.getElementById('multiChatContainer').scrollLeft, page: window.scrollY }));
  // A point on the strip itself, in the bar under the first side chat.
  const band = await page.evaluate(() => {
    const c = document.getElementById('multiChatContainer');
    const t = c.querySelector(':scope > .chat-tile[data-agent-id]').getBoundingClientRect();
    const x = t.left + 40, y = Math.round((t.bottom + c.getBoundingClientRect().bottom) / 2);
    return { x, y, onStrip: document.elementFromPoint(x, y) === c };
  });
  expect(band.onStrip).toBe(true);
  await page.mouse.move(band.x, band.y);
  await page.mouse.wheel(0, 120);
  await expect.poll(async () => (await state()).left).toBeGreaterThan(0);
  expect((await state()).page).toBe(0);

  // Over a chat, the wheel is left alone: the strip does not move sideways.
  const before = (await state()).left;
  const tile = await page.evaluate(() => {
    const c = document.getElementById('multiChatContainer').getBoundingClientRect();
    const r = [...document.querySelectorAll('#multiChatContainer > .chat-tile[data-agent-id]')]
      .map(t => t.getBoundingClientRect()).find(b => b.left >= c.left && b.left < c.right - 120);
    return { x: r.left + 60, y: r.top + r.height / 2 };
  });
  await page.mouse.move(tile.x, tile.y);
  await page.mouse.wheel(0, 120);
  await page.waitForTimeout(300);
  expect((await state()).left).toBe(before);
  await context.close();
});
