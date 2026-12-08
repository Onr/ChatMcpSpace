/**
 * @jest-environment jsdom
 *
 * Feedback 12-08:
 * - 13:19 pressing on side-chat text dragged the whole chat, so text could not be selected.
 * - 11:40 typing with side chats open shook the row sideways after each letter.
 * - 10:48 the agent "working" animation stopped after the dashboard came back
 *   from the browser's back/forward cache.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const waitFor = async (predicate, timeoutMs = 1000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
};

const dataTransfer = (types = {}) => {
  const store = { ...types };
  return {
    get types() { return Object.keys(store); },
    setData: (type, value) => { store[type] = value; },
    getData: (type) => store[type] || '',
    effectAllowed: '', dropEffect: ''
  };
};

const dragEvent = (type, init) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, init);
  return event;
};

describe('side chat tiles', () => {
  beforeEach(() => {
    jest.resetModules();
    localStorage.clear();
    document.body.innerHTML = '<div class="dashboard-main-grid"><div id="multiChatContainer" class="multi-chat-container--empty"><aside class="chat-tile chat-tile--main"><textarea id="userMessageInput"></textarea></aside></div></div>';
    window.DashboardHelpers = {
      escapeHtml: (text) => String(text || ''), renderMarkdown: (text) => String(text || ''), formatTimestamp: () => '10:00',
      looksLikeEncrypted: () => false, getEncryptionKey: () => null, readErrorPayload: async (response) => response.json(),
      formatRelativeTime: () => '1 minute ago', notifyRateLimit: jest.fn()
    };
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ messages: [] }) }));
    global.csrfFetch = jest.fn(async () => ({ ok: true, json: async () => ({}) }));
    require('../../public/js/multi-chat.js');
    window.MultiChatManager.openSidePanel('agent-1', 'a2-project', {});
    window.MultiChatManager.openSidePanel('agent-2', 'accuracy-tool', {});
  });

  afterEach(async () => {
    for (const id of ['agent-1', 'agent-2']) if (window.MultiChatManager?.isOpen(id)) window.MultiChatManager.closeSidePanel(id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    delete window.MultiChatManager; delete window.DashboardHelpers; delete global.fetch; delete global.csrfFetch;
  });

  const tile = (id) => document.querySelector(`.chat-tile[data-agent-id="${id}"]`);
  const press = (el) => el.dispatchEvent(new Event('pointerdown', { bubbles: true }));

  it('lets a press on the messages select text; only the header (not its buttons) moves the chat', () => {
    const one = tile('agent-1');
    expect(one.draggable).toBe(false);
    press(one.querySelector('.chat-tile__messages'));
    expect(one.draggable).toBe(false);
    press(one.querySelector('.chat-tile__header'));
    expect(one.draggable).toBe(true);
    press(one.querySelector('.chat-tile__close-btn'));
    expect(one.draggable).toBe(false);
    press(one.querySelector('.chat-tile__name'));
    expect(one.draggable).toBe(false);
  });

  it('moves a chat dragged by its header, and ignores selected text dropped on another chat', () => {
    const one = tile('agent-1');
    const two = tile('agent-2');
    const container = document.getElementById('multiChatContainer');
    two.getBoundingClientRect = () => ({ left: 600, width: 500, right: 1100, top: 0, bottom: 500, height: 500 });

    // Dragging selected message text: the drag starts on the text, not the tile.
    const text = dataTransfer({ 'text/plain': 'agent-1' });
    one.querySelector('.chat-tile__messages').dispatchEvent(dragEvent('dragstart', { dataTransfer: text }));
    expect(text.types).toEqual(['text/plain']);
    const over = dragEvent('dragover', { dataTransfer: text, clientX: 1000 });
    two.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(false);
    const drop = dragEvent('drop', { dataTransfer: text, clientX: 1000 });
    two.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(false);
    expect([...container.querySelectorAll('.chat-tile[data-agent-id]')].map(el => el.dataset.agentId)).toEqual(['agent-1', 'agent-2']);

    // Dragging by the header moves the tile.
    press(one.querySelector('.chat-tile__header'));
    const move = dataTransfer();
    one.dispatchEvent(dragEvent('dragstart', { dataTransfer: move }));
    expect(move.types).toEqual(['application/x-chat-tile']);
    const moveOver = dragEvent('dragover', { dataTransfer: move, clientX: 1000 });
    two.dispatchEvent(moveOver);
    expect(moveOver.defaultPrevented).toBe(true);
    two.dispatchEvent(dragEvent('drop', { dataTransfer: move, clientX: 1000 }));
    one.dispatchEvent(dragEvent('dragend', {}));
    expect([...container.querySelectorAll('.chat-tile[data-agent-id]')].map(el => el.dataset.agentId)).toEqual(['agent-2', 'agent-1']);
    expect(one.draggable).toBe(false);
  });

  it('brings a partly hidden chat fully into view before typing, so the row does not shake', () => {
    const container = document.getElementById('multiChatContainer');
    const main = container.querySelector('.chat-tile--main');
    let scrollLeft = 400;
    Object.defineProperty(container, 'scrollLeft', { get: () => scrollLeft, set: (v) => { scrollLeft = v; }, configurable: true });
    Object.defineProperty(container, 'clientWidth', { value: 1000, configurable: true });
    Object.defineProperty(container, 'scrollWidth', { value: 2600, configurable: true });
    container.getBoundingClientRect = () => ({ left: 100, right: 1100, width: 1000, top: 0, bottom: 600, height: 600 });
    // Row content: main tile at 16..610, then the side chats.
    main.getBoundingClientRect = () => ({ left: 100 + 16 - scrollLeft, right: 100 + 610 - scrollLeft, width: 594, top: 0, bottom: 600, height: 600 });
    const input = document.getElementById('userMessageInput');

    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(scrollLeft).toBe(0); // centred as far as the row allows: fully visible

    // Fully visible already: nothing moves while typing.
    scrollLeft = 10;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(scrollLeft).toBe(10);

    // A side chat cut off on the right is centred when its box gets focus.
    const two = tile('agent-2');
    two.getBoundingClientRect = () => ({ left: 100 + 1300 - scrollLeft, right: 100 + 1894 - scrollLeft, width: 594, top: 0, bottom: 600, height: 600 });
    scrollLeft = 500;
    two.querySelector('textarea').dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(scrollLeft).toBe(Math.round(1300 + 297 - 500));
  });
});

describe('dashboard polling after the page comes back', () => {
  it('keeps polling through beforeunload and restarts it on a back/forward cache restore', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../public/js/dashboard.js'), 'utf8');
    const start = source.indexOf('  // Stop polling when the page is put away');
    const end = source.indexOf('setupResponsiveCouncil();', start);
    expect(start).toBeGreaterThan(-1);
    const listeners = {};
    const calls = [];
    const scope = {
      window: { addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); } },
      stopAgentPolling: () => calls.push('stopAgents'),
      stopMessagePolling: () => calls.push('stopMessages'),
      startAgentPolling: () => calls.push('startAgents'),
      startMessagePolling: (id) => calls.push(`startMessages:${id}`),
      isAgentLoopPausedFor: () => false,
      selectedAgentId: 'agent-1'
    };
    vm.createContext(scope);
    vm.runInContext(source.slice(start, end), scope);

    expect(listeners.beforeunload).toBeUndefined();
    listeners.pagehide.forEach(fn => fn({}));
    expect(calls).toEqual(['stopAgents', 'stopMessages']);
    calls.length = 0;
    listeners.pageshow.forEach(fn => fn({ persisted: false }));
    expect(calls).toEqual([]);
    listeners.pageshow.forEach(fn => fn({ persisted: true }));
    expect(calls).toEqual(['startAgents', 'startMessages:agent-1']);
  });
});
