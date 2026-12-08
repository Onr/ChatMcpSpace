/**
 * @jest-environment jsdom
 *
 * Feedback 12-07 13:22: the side chat of an agent whose chat is shared in
 * place showed the old private messages, not the shared chat the main chat
 * shows, and none of its history.
 */
describe('side chat for an agent shared in place', () => {
  const waitFor = async (predicate, timeoutMs = 1500) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) return;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for condition');
  };
  const room = { agentId: 'agent-1', agentName: 'peer-notes-d', role: 'owner', mode: 'shared', conversationId: 'room-1', capabilities: { read: true, send: true } };
  let roomMessages;

  beforeEach(() => {
    jest.resetModules();
    localStorage.clear();
    document.body.innerHTML = '<div class="dashboard-main-grid"><div id="multiChatContainer" class="multi-chat-container--empty"></div></div>';
    window.showError = jest.fn();
    window.DashboardHelpers = {
      escapeHtml: (text) => String(text || ''), renderMarkdown: (text) => String(text || ''), formatTimestamp: () => '10:00',
      looksLikeEncrypted: () => false, getEncryptionKey: () => null, readErrorPayload: async (response) => response.json(), notifyRateLimit: jest.fn()
    };
    roomMessages = [
      { messageId: 's1', type: 'user_message', content: 'spawn an agent for the accuracy repo', timestamp: '2026-12-07T13:12:13Z', readAt: '2026-12-07T13:12:20Z', sharedConversationId: 'room-1', sharedSequence: 1 },
      { messageId: 's2', type: 'agent_message', content: 'Created it.', timestamp: '2026-12-07T13:13:56Z', sharedConversationId: 'room-1', sharedSequence: 2 }
    ];
    window.InPlaceChat = {
      readRoomTail: jest.fn(async () => roomMessages.map((m) => ({ ...m }))),
      sendRoomText: jest.fn(async (context, text) => {
        roomMessages.push({ messageId: 's3', type: 'user_message', content: text, timestamp: '2026-12-07T14:00:00Z', readAt: null, deliveryState: 'delivered', sharedConversationId: 'room-1', sharedSequence: 3 });
        return { messageId: 's3' };
      })
    };
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ messages: [{ messageId: 'old', type: 'user_message', content: 'ping', timestamp: '2026-11-30T08:45:53Z', readAt: '2026-11-30T08:46:00Z' }] }) }));
    global.csrfFetch = jest.fn(async () => ({ ok: true, json: async () => ({}) }));
    require('../../public/js/multi-chat.js');
  });

  afterEach(async () => {
    if (window.MultiChatManager?.isOpen('agent-1')) window.MultiChatManager.closeSidePanel('agent-1');
    await new Promise((resolve) => setTimeout(resolve, 20));
    delete window.MultiChatManager; delete window.DashboardHelpers; delete window.InPlaceChat; delete window.showError;
    delete global.fetch; delete global.csrfFetch;
  });

  it('switches to the shared chat, sends there, and offers no private delete', async () => {
    window.MultiChatManager.openSidePanel('agent-1', 'peer-notes-d', {});
    await waitFor(() => document.querySelector('[data-tile-msg-id="old"]'));
    // The chat list arrives: this agent's chat is shared in place.
    window.MultiChatManager.updateContexts([room]);
    await waitFor(() => document.querySelector('[data-tile-msg-id="s2"]'));
    const tile = document.querySelector('.chat-tile[data-agent-id="agent-1"]');
    expect(tile.querySelector('[data-tile-msg-id="old"]')).toBeNull();
    expect(tile.classList.contains('chat-tile--shared-room')).toBe(true);
    expect(tile.querySelector('.chat-tile__shared-note').textContent).toContain('same messages as the main chat');
    expect(tile.querySelector('.chat-tile__textarea').placeholder).toBe('Message everyone in this shared chat…');
    expect(window.InPlaceChat.readRoomTail).toHaveBeenCalledWith(room, { limit: 40 });
    expect(tile.querySelector('[data-tile-msg-id="s1"] .message-delete-btn')).toBeNull();

    const textarea = tile.querySelector('.chat-tile__textarea');
    const sendButton = tile.querySelector('.chat-tile__send-btn');
    textarea.value = 'ping';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => !sendButton.disabled);
    sendButton.click();
    await waitFor(() => document.querySelector('[data-tile-msg-id="s3"]'));
    expect(window.InPlaceChat.sendRoomText).toHaveBeenCalledWith(room, 'ping');
    expect(global.csrfFetch.mock.calls.some(([url, options]) => url === '/api/user/messages' && options?.method === 'POST')).toBe(false);

    // Shared rooms batch waiting messages: no Queued guess, just Working.
    window.MultiChatManager.syncWorkingStatus([{ agentId: 'agent-1', isWorking: true, lastSeenAt: new Date().toISOString() }]);
    expect(tile.querySelector('.chat-tile__messages').dataset.agentWorking).toBe('false');
    expect(tile.querySelector('.chat-tile__status-line').textContent).toBe('Working…');

    // Unshared again: back to the private chat.
    window.MultiChatManager.updateContexts([]);
    await waitFor(() => document.querySelector('[data-tile-msg-id="old"]'));
    expect(tile.classList.contains('chat-tile--shared-room')).toBe(false);
  });
});
