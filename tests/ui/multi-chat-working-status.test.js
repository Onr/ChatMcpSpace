/**
 * @jest-environment jsdom
 *
 * Feedback 12-07 12:52: a side chat showed no sign that its agent was busy
 * with an earlier message (or not running), so a new message looked ignored.
 */
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '../../public/css/style.css'), 'utf8');

describe('side chat working state', () => {
  const waitFor = async (predicate, timeoutMs = 1000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) return;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for condition');
  };
  const now = Date.now();
  const messages = [
    { messageId: 'u1', type: 'user_message', content: 'earlier task', timestamp: new Date(now - 60000).toISOString(), readAt: new Date(now - 50000).toISOString() },
    { messageId: 'a1', type: 'agent_message', content: 'done', timestamp: new Date(now - 50000).toISOString() },
    { messageId: 'u2', type: 'user_message', content: 'long task', timestamp: new Date(now - 40000).toISOString(), readAt: null, deliveryState: 'delivered' },
    { messageId: 'u3', type: 'user_message', content: 'ping', timestamp: new Date(now - 20000).toISOString(), readAt: null, deliveryState: 'delivered' }
  ];

  beforeEach(() => {
    jest.resetModules();
    localStorage.clear();
    document.body.innerHTML = '<div class="dashboard-main-grid"><div id="multiChatContainer" class="multi-chat-container--empty"></div></div>';
    window.DashboardHelpers = {
      escapeHtml: (text) => String(text || ''), renderMarkdown: (text) => String(text || ''), formatTimestamp: () => '10:00',
      looksLikeEncrypted: () => false, getEncryptionKey: () => null, readErrorPayload: async (response) => response.json(),
      formatRelativeTime: () => '2 hours ago', notifyRateLimit: jest.fn()
    };
    global.fetch = jest.fn(async (url) => ({ ok: true, json: async () => (String(url).startsWith('/api/user/messages/agent-1') ? { messages } : {}) }));
    global.csrfFetch = jest.fn(async () => ({ ok: true, json: async () => ({}) }));
    require('../../public/js/multi-chat.js');
  });

  afterEach(async () => {
    if (window.MultiChatManager?.isOpen('agent-1')) window.MultiChatManager.closeSidePanel('agent-1');
    await new Promise((resolve) => setTimeout(resolve, 20));
    delete window.MultiChatManager; delete window.DashboardHelpers; delete global.fetch; delete global.csrfFetch;
  });

  it('says the agent is working, marks later unread messages Queued, and warns when it is not running', async () => {
    window.MultiChatManager.openSidePanel('agent-1', 'a2-project', {});
    await waitFor(() => document.querySelector('[data-tile-msg-id="u3"]'));
    const tile = document.querySelector('.chat-tile[data-agent-id="agent-1"]');
    const line = tile.querySelector('.chat-tile__status-line');
    const area = tile.querySelector('.chat-tile__messages');
    expect(document.querySelector('[data-tile-msg-id="u1"]').dataset.read).toBe('true');
    expect(document.querySelector('[data-tile-msg-id="u3"]').dataset.messageType).toBe('user_message');

    window.MultiChatManager.syncWorkingStatus([{ agentId: 'agent-1', isWorking: true, lastSeenAt: new Date().toISOString() }]);
    expect(line.hidden).toBe(false);
    expect(line.dataset.tone).toBe('working');
    expect(line.textContent).toBe('Working on an earlier message. 1 waiting message runs after it.');
    expect(area.dataset.agentWorking).toBe('true');
    // Only the message after the one in progress is labelled Queued.
    const queued = [...area.querySelectorAll('[data-message-type="user_message"]:not([data-read="true"]) ~ [data-message-type="user_message"]:not([data-read="true"])')];
    expect(queued.map((el) => el.dataset.tileMsgId)).toEqual(['u3']);
    expect(css).toContain('.chat-tile__messages[data-agent-working="true"] > [data-message-type="user_message"]:not([data-read="true"]) ~ [data-message-type="user_message"]:not([data-read="true"]) .message-read-indicator--delivered::after');

    window.MultiChatManager.syncWorkingStatus([{ agentId: 'agent-1', isWorking: false, lastSeenAt: new Date(now - 2 * 3600000).toISOString() }]);
    expect(line.dataset.tone).toBe('offline');
    expect(line.textContent).toBe('Not running, last check-in 2 hours ago. Your message waits until the agent is started again.');

    window.MultiChatManager.syncWorkingStatus([{ agentId: 'agent-1', isWorking: false, lastSeenAt: new Date().toISOString() }]);
    expect(line.hidden).toBe(true);
    expect(area.dataset.agentWorking).toBe('false');
  });
});

// Feedback 12-07 12:30: Stop ends the task in progress, not the agent.
describe('side chat Stop', () => {
  const waitFor = async (predicate, timeoutMs = 1000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) { if (predicate()) return; await new Promise((resolve) => setTimeout(resolve, 10)); }
    throw new Error('Timed out waiting for condition');
  };
  const messages = [
    { messageId: '11111111-1111-4111-8111-111111111111', type: 'user_message', content: 'long task', timestamp: '2026-12-07T12:29:16Z', readAt: null, deliveryState: 'delivered' },
    { messageId: '22222222-2222-4222-8222-222222222222', type: 'user_message', content: 'ping', timestamp: '2026-12-07T12:50:32Z', readAt: null, deliveryState: 'delivered' }
  ];
  beforeEach(() => {
    jest.resetModules();
    document.body.innerHTML = '<div class="dashboard-main-grid"><div id="multiChatContainer" class="multi-chat-container--empty"></div></div>';
    window.DashboardHelpers = { escapeHtml: (t) => String(t || ''), renderMarkdown: (t) => String(t || ''), formatTimestamp: () => '10:00',
      looksLikeEncrypted: () => false, getEncryptionKey: () => null, readErrorPayload: async (r) => r.json(), notifyRateLimit: jest.fn() };
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ messages }) }));
    global.csrfFetch = jest.fn(async () => ({ ok: true, json: async () => ({ status: 'requested' }) }));
    window.confirm = jest.fn(() => false);
    require('../../public/js/multi-chat.js');
  });
  afterEach(async () => {
    if (window.MultiChatManager?.isOpen('agent-1')) window.MultiChatManager.closeSidePanel('agent-1');
    await new Promise((resolve) => setTimeout(resolve, 20));
    delete window.MultiChatManager; delete window.DashboardHelpers; delete global.fetch; delete global.csrfFetch; delete window.confirm;
  });

  it('stops the task in progress when the runner can, and asks before shutting down otherwise', async () => {
    window.MultiChatManager.openSidePanel('agent-1', 'a2-project', {});
    await waitFor(() => document.querySelector('[data-tile-msg-id="22222222-2222-4222-8222-222222222222"]'));
    const tile = document.querySelector('.chat-tile[data-agent-id="agent-1"]');
    window.MultiChatManager.syncWorkingStatus([{ agentId: 'agent-1', isWorking: true, supportsInterrupt: true, lastSeenAt: new Date().toISOString() }]);
    tile.querySelector('.chat-tile__stop-btn').click();
    await waitFor(() => global.csrfFetch.mock.calls.length === 1);
    const [url, options] = global.csrfFetch.mock.calls[0];
    expect(url).toBe('/api/user/agents/agent-1/interrupt');
    expect(JSON.parse(options.body)).toEqual({ messageId: '11111111-1111-4111-8111-111111111111' });
    expect(window.confirm).not.toHaveBeenCalled();
    await waitFor(() => tile.querySelector('.chat-tile__status-line').textContent.startsWith('Stopping the current task'));
    window.MultiChatManager.syncWorkingStatus([{ agentId: 'agent-1', isWorking: true, supportsInterrupt: true, lastSeenAt: new Date().toISOString() }]);
    expect(tile.querySelector('.chat-tile__status-line').textContent).toMatch(/^Stopping the current task/);

    // An older runner: Stop would shut the agent down, so it asks first.
    window.MultiChatManager.syncWorkingStatus([{ agentId: 'agent-1', isWorking: true, supportsInterrupt: false, lastSeenAt: new Date().toISOString() }]);
    tile.querySelector('.chat-tile__stop-btn').click();
    await waitFor(() => window.confirm.mock.calls.length === 1);
    expect(window.confirm.mock.calls[0][0]).toContain('Stop shuts it down');
    expect(global.csrfFetch.mock.calls.some(([u]) => u.endsWith('/stop'))).toBe(false);
  });
});
