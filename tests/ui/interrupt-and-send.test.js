/** @jest-environment jsdom */
// Feedback 12-06 11:08: queue is the default; offer interrupt-and-send with
// clear feedback, keeping the long-press Send options.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '../..');
const dashboard = fs.readFileSync(path.join(root, 'public/js/dashboard.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');

function topLevelFunction(name) {
  const start = dashboard.search(new RegExp(`\\n(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`missing ${name}`);
  const end = dashboard.indexOf('\n}\n', start);
  return dashboard.slice(start, end + 3);
}

const msg = (id, read) => `<div data-message-id="${id}" data-message-type="user_message"${read ? ' data-read="true"' : ''}><span class="message-read-indicator message-read-indicator--${read ? 'read' : 'delivered'}"></span></div>`;

function load({ agent, sendResult = true, interruptResponse = { ok: true, status: 200, json: async () => ({ status: 'requested' }) } } = {}) {
  const calls = [];
  const context = {
    document, window: { csrfToken: 'csrf' }, CSS: { escape: (value) => String(value) }, console,
    currentAgentList: [agent], selectedAgentId: agent.agentId, selectedChatContext: { mode: 'private' },
    userMessageInput: { value: 'do this instead' },
    summarizeRunOverrides: () => 'Default settings', getPendingRunOverrides: () => null,
    escapeScheduledMessageHtml: (value) => value, openRunSettingsDialog: jest.fn(), openScheduleMessageDialog: jest.fn(), openScheduledMessagesDialog: jest.fn(),
    sendUserMessage: jest.fn(async () => { calls.push('send'); return sendResult; }),
    csrfFetch: jest.fn(async (url, options) => { calls.push(['interrupt', url, JSON.parse(options.body)]); return interruptResponse; }),
    readErrorPayload: async (response) => response.json(),
    showSuccessMessage: jest.fn(), showErrorMessage: jest.fn(),
    interruptRequestedMessageIds: new Map()
  };
  vm.createContext(context);
  for (const name of ['getChatQueueState', 'markInterruptRequested', 'interruptAndSend', 'openScheduleMessageActions']) vm.runInContext(topLevelFunction(name), context);
  return { context, calls };
}

beforeEach(() => {
  document.body.innerHTML = `<div id="conversationArea" data-agent-working="true">${msg('old', true)}${msg('current')}<div data-message-type="agent_message"></div>${msg('next')}</div>`;
});

test('a working agent that can interrupt gets Add to queue first and Interrupt and send second', () => {
  const { context } = load({ agent: { agentId: 'a1', isWorking: true, supportsInterrupt: true } });
  context.openScheduleMessageActions();
  const dialog = document.getElementById('scheduleMessageActionsDialog');
  const buttons = [...dialog.querySelectorAll('button')].map((button) => button.textContent.trim());
  expect(buttons.indexOf('Add to queue')).toBeLessThan(buttons.indexOf('Interrupt and send'));
  expect(buttons).toContain('Choose send time');
  expect(dialog.querySelector('[data-agent-busy-note]').textContent).toMatch(/stops the current turn now; anything it already changed stays\. 1 earlier message is already waiting and runs first\./);
});

test('agents whose runner cannot interrupt, idle agents and shared chats get no interrupt button', () => {
  let { context } = load({ agent: { agentId: 'a1', isWorking: true, supportsInterrupt: false } });
  context.openScheduleMessageActions();
  expect(document.querySelector('[data-interrupt-send]')).toBeNull();
  expect(document.querySelector('[data-agent-busy-note]').textContent).toContain('waits in the queue');
  ({ context } = load({ agent: { agentId: 'a1', isWorking: false, supportsInterrupt: true } }));
  context.openScheduleMessageActions();
  expect(document.querySelector('[data-interrupt-send]')).toBeNull();
  expect(document.querySelector('[data-send-now]').textContent).toBe('Send now');
  ({ context } = load({ agent: { agentId: 'a1', isWorking: true, supportsInterrupt: true } }));
  context.selectedChatContext = { mode: 'shared' };
  context.openScheduleMessageActions();
  expect(document.querySelector('[data-interrupt-send]')).toBeNull();
});

test('Interrupt and send queues the message first, then stops the turn that was in progress', async () => {
  const { context, calls } = load({ agent: { agentId: 'a1', isWorking: true, supportsInterrupt: true } });
  context.openScheduleMessageActions();
  document.querySelector('[data-interrupt-send]').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(calls).toEqual(['send', ['interrupt', '/api/user/agents/a1/interrupt', { messageId: 'current' }]]);
  expect(document.querySelector('[data-message-id="current"]').dataset.interrupting).toBe('true');
  expect(context.interruptRequestedMessageIds.has('current')).toBe(true);
  expect(context.showSuccessMessage.mock.calls[0][0]).toContain('Stopping the current turn');
});

test('a failed send never interrupts, and a finished turn is reported plainly', async () => {
  let { context, calls } = load({ agent: { agentId: 'a1', isWorking: true, supportsInterrupt: true }, sendResult: false });
  await context.interruptAndSend('current');
  expect(calls).toEqual(['send']);
  ({ context, calls } = load({ agent: { agentId: 'a1', isWorking: true, supportsInterrupt: true },
    interruptResponse: { ok: false, status: 409, json: async () => ({ error: { code: 'TURN_ALREADY_FINISHED', message: 'That turn has already finished.' } }) } }));
  await context.interruptAndSend('current');
  expect(context.showSuccessMessage.mock.calls[0][0]).toContain('already finished');
  expect(document.querySelector('[data-message-id="current"]').dataset.interrupting).toBeUndefined();
});

test('the stylesheet shows Stopping… on the interrupted turn until the agent reads it', () => {
  const rule = css.match(/\n([^\n{]*\[data-interrupting="true"\][^{]*?)::after \{\s*content: 'Stopping…';/);
  expect(rule).not.toBeNull();
  document.querySelector('[data-message-id="current"]').dataset.interrupting = 'true';
  expect([...document.querySelectorAll(rule[1].trim())].map((el) => el.closest('[data-message-id]').dataset.messageId)).toEqual(['current']);
  document.querySelector('[data-message-id="current"]').dataset.read = 'true';
  expect(document.querySelectorAll(rule[1].trim())).toHaveLength(0);
});

test('createMessageElement keeps the Stopping… label across re-renders and sendUserMessage reports success', () => {
  expect(topLevelFunction('createMessageElement')).toMatch(/interruptRequestedMessageIds\.get\(message\.messageId\) > Date\.now\(\)\)[\s\S]{0,40}div\.dataset\.interrupting = 'true'/);
  expect(topLevelFunction('sendUserMessage')).toMatch(/updateComposerState\(\);\n    return true;/);
});
