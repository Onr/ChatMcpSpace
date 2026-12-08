/** @jest-environment jsdom */
// Feedback 12-06: the image option was easy to miss, and messages sent while
// an agent works gave no sign that they wait for the current turn.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '../..');
const layout = fs.readFileSync(path.join(root, 'views/layout.ejs'), 'utf8');
const feedbackJs = fs.readFileSync(path.join(root, 'public/js/feedback.js'), 'utf8');
const dashboard = fs.readFileSync(path.join(root, 'public/js/dashboard.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');

function topLevelFunction(name) {
  const start = dashboard.search(new RegExp(`\\n(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`missing ${name}`);
  const end = dashboard.indexOf('\n}\n', start);
  return dashboard.slice(start, end + 3);
}

describe('feedback image', () => {
  let listeners, fetch, created, revoked;

  function mount() {
    const panel = layout.match(/<div id="feedbackPanel"[\s\S]*?<!-- Success State -->/)[0] + '</div>';
    document.body.innerHTML = `<button id="feedbackTriggerBtn"></button>${panel}`;
    document.getElementById('feedbackPanel').classList.add('is-open');
    listeners = {};
    fetch = jest.fn(() => Promise.resolve({ ok: true, json: async () => ({}) }));
    created = []; revoked = [];
    const URLStub = { createObjectURL: (file) => { created.push(file); return `blob:${created.length}`; }, revokeObjectURL: (url) => revoked.push(url) };
    const doc = {
      getElementById: (id) => document.getElementById(id),
      addEventListener: (name, fn) => { listeners[name] = fn; },
      querySelector: (sel) => document.querySelector(sel),
      get activeElement() { return document.activeElement; }
    };
    vm.runInNewContext(feedbackJs, {
      document: doc, localStorage, console, fetch, FormData, File, URL: URLStub, setTimeout, clearTimeout,
      window: { location: { href: 'https://fixture.example' }, csrfToken: 'csrf' }
    });
    listeners.DOMContentLoaded();
  }

  function pasteEvent({ files = [], text = '' }) {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    const items = files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file }));
    if (text) items.push({ kind: 'string', type: 'text/plain', getAsFile: () => null });
    event.clipboardData = {
      items, files, types: [...(files.length ? ['Files'] : []), ...(text ? ['text/plain'] : [])],
      getData: (type) => (type === 'text/plain' ? text : '')
    };
    return event;
  }

  beforeEach(() => { localStorage.clear(); mount(); });

  test('the panel shows a real Add image button and tells people they can paste', () => {
    const button = document.querySelector('label.feedback-image-btn[for="feedbackImageInput"]');
    expect(button.textContent).toContain('Add image');
    expect(document.querySelector('.feedback-image-tip').textContent).toMatch(/paste/);
    expect(document.getElementById('feedbackTextarea').placeholder).toMatch(/paste a screenshot/i);
    expect(css).toMatch(/\.feedback-image-btn \{/);
  });

  test('pasting a screenshot attaches it with a preview and sends it with the feedback', async () => {
    const textarea = document.getElementById('feedbackTextarea');
    const shot = new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' });
    const event = pasteEvent({ files: [shot] });
    textarea.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(document.getElementById('feedbackImagePreview').classList.contains('hidden')).toBe(false);
    expect(document.getElementById('feedbackImageThumb').getAttribute('src')).toBe('blob:1');
    expect(document.getElementById('feedbackImageName').textContent).toMatch(/^screenshot-.*\.png$/);

    textarea.value = 'Looks wrong here'; textarea.dispatchEvent(new Event('input'));
    document.getElementById('feedbackSendBtn').click();
    await new Promise((r) => setTimeout(r, 0));
    const body = fetch.mock.calls[0][1].body;
    expect(body.get('image').name).toMatch(/^screenshot-/);
    expect(body.get('message')).toBe('Looks wrong here');
    // Sent: the preview clears and its object URL is released.
    expect(document.getElementById('feedbackImagePreview').classList.contains('hidden')).toBe(true);
    expect(revoked).toEqual(['blob:1']);
  });

  test('an attached image with no text says a few words are needed and keeps Send disabled', () => {
    const shot = new File([new Uint8Array([1])], 'image.png', { type: 'image/png' });
    document.getElementById('feedbackTextarea').dispatchEvent(pasteEvent({ files: [shot] }));
    expect(document.getElementById('feedbackSendBtn').disabled).toBe(true);
    expect(document.querySelector('.feedback-image-tip').textContent).toMatch(/Add a few words/);
    document.getElementById('feedbackImageClear').click();
    expect(document.querySelector('.feedback-image-tip').textContent).toMatch(/paste/);
  });

  test('a saved draft still restores on load', () => {
    localStorage.setItem('feedback_draft', 'half-written note');
    mount();
    expect(document.getElementById('feedbackTextarea').value).toBe('half-written note');
    expect(document.getElementById('feedbackSendBtn').disabled).toBe(false);
  });

  test('a clipboard that also has text keeps the normal text paste', () => {
    const shot = new File([new Uint8Array([1])], 'image.png', { type: 'image/png' });
    const event = pasteEvent({ files: [shot], text: 'copied paragraph' });
    document.getElementById('feedbackTextarea').dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(document.getElementById('feedbackImagePreview').classList.contains('hidden')).toBe(true);
  });

  test('a rejected image shows an error and then restores the anonymity hint', () => {
    jest.useFakeTimers();
    try {
      mount();
      const hint = document.querySelector('.feedback-panel-hint');
      const original = hint.textContent;
      const big = new File([new Uint8Array(10)], 'notes.pdf', { type: 'application/pdf' });
      const drop = new Event('drop', { bubbles: true, cancelable: true });
      drop.dataTransfer = { types: ['Files'], files: [big] };
      document.getElementById('feedbackPanel').dispatchEvent(drop);
      expect(hint.textContent).toMatch(/PNG, JPEG, WebP, or GIF/);
      jest.advanceTimersByTime(4100);
      expect(hint.textContent).toBe(original);
    } finally {
      jest.useRealTimers();
    }
  });

  test('dropping an image on the panel attaches it', () => {
    const shot = new File([new Uint8Array([1])], 'bug.jpg', { type: 'image/jpeg' });
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = { types: ['Files'], files: [shot] };
    document.getElementById('feedbackPanel').dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(document.getElementById('feedbackImageName').textContent).toBe('bug.jpg');
  });
});

describe('queued messages while the agent works', () => {
  const rule = css.match(/\n([^\n{]*#conversationArea\[data-agent-working="true"\][^{]*?)::after \{\s*content: 'Queued';/);

  test('the stylesheet labels later unread messages as Queued', () => {
    expect(rule).not.toBeNull();
  });

  test('the first unread message is in progress; later unread ones are queued', () => {
    const selector = rule[1].trim();
    const msg = (id, read) => `<div data-message-id="${id}" data-message-type="user_message"${read ? ' data-read="true"' : ''}><span class="message-read-indicator message-read-indicator--${read ? 'read' : 'delivered'}"></span></div>`;
    document.body.innerHTML = `<div id="conversationArea" data-agent-working="true">${msg('old', true)}${msg('current')}<div data-message-type="agent_message"></div>${msg('next')}${msg('later')}</div>`;
    const queued = [...document.querySelectorAll(selector)].map((el) => el.closest('[data-message-id]').dataset.messageId);
    expect(queued).toEqual(['next', 'later']);
    document.getElementById('conversationArea').dataset.agentWorking = 'false';
    expect(document.querySelectorAll(selector)).toHaveLength(0);
    // Shared chats reuse the same area; they never show Queued.
    document.getElementById('conversationArea').dataset.agentWorking = 'true';
    document.body.classList.add('dashboard-shared-chat');
    expect(document.querySelectorAll(selector)).toHaveLength(0);
    document.body.classList.remove('dashboard-shared-chat');
  });

  test('messages rendered by the real createMessageElement are siblings the selector can match', () => {
    const fn = topLevelFunction('createMessageElement');
    // The element it returns is the one carrying data-message-type, with no wrapper.
    expect(fn).toMatch(/const div = document\.createElement\('div'\);/);
    expect(fn).toMatch(/div\.dataset\.messageType = 'user_message';/);
    expect(fn.trimEnd().endsWith('return div;\n}')).toBe(true);
    expect(dashboard).toMatch(/const pendingElements = document\.createDocumentFragment\(\);/);
  });

  test('the chat header sync marks the conversation as working for private chats only', () => {
    const fn = topLevelFunction('syncSelectedChatHeader');
    expect(fn).toMatch(/queueArea\.dataset\.agentWorking = isWorking && !shared \? 'true' : 'false'/);
    // Switching chats resets it from the new agent's state.
    const at = dashboard.indexOf('  selectedAgentId = agentId;');
    const select = dashboard.slice(at, dashboard.indexOf('forceScrollToBottomOnNextRender', at));
    expect(select).toMatch(/queueArea\.dataset\.agentWorking = /);
  });

  test.each([[true, 'Add to queue'], [false, 'Send now']])('send options while working=%s say "%s"', (working, label) => {
    document.body.innerHTML = '<textarea id="userMessageInput">hello</textarea>';
    const sandbox = {
      document, selectedChatContext: null, selectedAgentId: 'a1',
      currentAgentList: [{ agentId: 'a1', isWorking: working }],
      userMessageInput: document.getElementById('userMessageInput'),
      summarizeRunOverrides: () => 'Default', getPendingRunOverrides: () => ({}),
      escapeScheduledMessageHtml: (v) => String(v),
      openRunSettingsDialog() {}, openScheduleMessageDialog() {}, openScheduledMessagesDialog() {},
      sendUserMessage() {}, setTimeout
    };
    vm.runInNewContext(topLevelFunction('openScheduleMessageActions'), sandbox);
    try { sandbox.openScheduleMessageActions(); } catch (_) { /* Later wiring needs more of the page. */ }
    const dialog = document.getElementById('scheduleMessageActionsDialog');
    expect(dialog.querySelector('[data-send-now]').textContent).toBe(label);
    expect(Boolean(dialog.querySelector('[data-agent-busy-note]'))).toBe(working);
  });
});

// Feedback 12-07 13:54: sending feedback from a page left open a long time
// failed with 403 "Invalid CSRF token" and the text was not saved.
describe('feedback with an old security token', () => {
  test('gets a fresh token and sends once more', async () => {
    const panel = layout.match(/<div id="feedbackPanel"[\s\S]*?<!-- Success State -->/)[0] + '</div>';
    document.body.innerHTML = `<button id="feedbackTriggerBtn"></button>${panel}`;
    document.getElementById('feedbackPanel').classList.add('is-open');
    const listeners = {};
    const win = { location: { href: 'https://fixture.example' }, csrfToken: 'old' };
    const sentTokens = [];
    const fetch = jest.fn(async (url, options = {}) => {
      if (url === '/csrf-token') return { ok: true, json: async () => ({ csrfToken: 'fresh' }) };
      sentTokens.push(options.headers['X-CSRF-Token']);
      if (options.headers['X-CSRF-Token'] === 'old') {
        const body = { error: { code: 'CSRF_TOKEN_INVALID', message: 'Invalid CSRF token' } };
        return { ok: false, status: 403, json: async () => body, clone: () => ({ json: async () => body }) };
      }
      return { ok: true, status: 201, json: async () => ({}) };
    });
    const doc = {
      getElementById: (id) => document.getElementById(id),
      addEventListener: (name, fn) => { listeners[name] = fn; },
      querySelector: (sel) => document.querySelector(sel),
      get activeElement() { return document.activeElement; }
    };
    vm.runInNewContext(feedbackJs, {
      document: doc, localStorage, console, fetch, FormData, File, URL, setTimeout, clearTimeout, window: win
    });
    listeners.DOMContentLoaded();
    const textarea = document.getElementById('feedbackTextarea');
    textarea.value = 'the notice is stuck';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('feedbackSendBtn').click();
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sentTokens).toEqual(['old', 'fresh']);
    expect(win.csrfToken).toBe('fresh');
    expect(document.querySelector('.feedback-panel-hint').textContent).not.toMatch(/Invalid CSRF token/);
  });
});
