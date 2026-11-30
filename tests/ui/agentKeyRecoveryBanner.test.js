/** @jest-environment jsdom */
// Owner-browser states for an agent that cannot read the owner's messages.
const { webcrypto } = require('crypto');
const { TextEncoder } = require('util');
global.TextEncoder = global.TextEncoder || TextEncoder;
Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
const recovery = require('../../public/js/agent-key-recovery');

const request = over => ({ requestId: 'r-' + Math.random(), agentId: 'a1', agentName: 'helper', status: 'pending',
  runtimeLive: true, agentPublicKey: null, identityPin: { v: 1, iv: 'AAAAAAAAAAAAAAAA', data: 'runner-published' }, ...over });

async function show(requests, deps = {}) {
  document.body.innerHTML = '';
  const ui = recovery.create({ api: jest.fn(async () => ({ requests })), subtle: webcrypto.subtle, ...deps });
  await ui.refresh();
  return { ui, cards: [...document.querySelectorAll('.agent-key-recovery-card')] };
}
const actions = card => [...card.querySelectorAll('button')].map(b => b.dataset.action);

test('online runner offers a browser send button and no terminal step', async () => {
  const { cards } = await show([request()]);
  expect(cards).toHaveLength(1);
  expect(actions(cards[0])).toEqual(['send']);
  expect(cards[0].textContent).toMatch(/Your password is never sent/);
  expect(cards[0].textContent).not.toMatch(/set-password|terminal/i);
});

test('offline runner explains what is needed and only then mentions the terminal fallback', async () => {
  const { cards } = await show([request({ runtimeLive: false })]);
  expect(actions(cards[0])).toEqual([]);
  expect(cards[0].textContent).toMatch(/offline right now/);
  expect(cards[0].querySelector('a').textContent).toBe('Terminal fallback');
});

test('a locked browser asks to unlock before sending; nothing is posted', async () => {
  const pending = request();
  const api = jest.fn(async () => ({ requests: [pending] }));
  const unlock = jest.fn();
  const { ui } = await show(null, { api, unlock, getKey: async () => null });
  await ui.send(ui.state.requests[0]);
  expect(api.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(0);
  const card = document.querySelector('.agent-key-recovery-card');
  expect(card.textContent).toMatch(/Unlock your private chats/);
  card.querySelector('[data-action="unlock"]').click();
  expect(unlock).toHaveBeenCalled();
});

test('delivered, rejected and applied states are explained; applied can be dismissed', async () => {
  const applied = request({ status: 'applied' });
  const { cards } = await show([request({ status: 'delivered' }), request({ status: 'rejected', reason: 'mismatch' }), applied]);
  expect(cards[0].textContent).toMatch(/Waiting for helper to check it/);
  expect(actions(cards[0])).toEqual([]);
  expect(cards[1].textContent).toMatch(/does not match/);
  expect(actions(cards[1])).toEqual(['send']);
  expect(cards[2].textContent).toMatch(/accepted the key/);
  cards[2].querySelector('[data-action="dismiss"]').click();
  expect(document.querySelectorAll('.agent-key-recovery-card')).toHaveLength(2);
});

test('an invitee who accepted is told the key comes from a manager browser, with no terminal step', () => {
  const source = require('fs').readFileSync(require('path').join(__dirname, '../../public/js/shared-chat.js'), 'utf8');
  const copy = /pending \? '([^']+)'/.exec(source)[1];
  expect(copy).toMatch(/Accepting does not include the chat key/);
  expect(copy).toMatch(/manager provides it automatically the next time they open this chat in their browser/);
  expect(copy).not.toMatch(/terminal|set-password|agent-cli/i);
});

test('an agent that never published an identity pin gets no send button, only the terminal fallback', async () => {
  const { cards } = await show([request({ identityPin: null })]);
  expect(actions(cards[0])).toEqual([]);
  expect(cards[0].textContent).toMatch(/has not confirmed its identity/);
  expect(cards[0].querySelector('a').textContent).toBe('Terminal fallback');
  expect(cards[0].textContent).not.toMatch(/Reset trust/);
});
