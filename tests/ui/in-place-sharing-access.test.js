/** @jest-environment jsdom */
const fs = require('fs');
const path = require('path');
const script = fs.readFileSync(path.join(__dirname, '../../public/js/in-place-chat.js'), 'utf8');
const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const owner = id => ({ conversationId: id, agentId: 'agent', agentName: 'AgentsMCPspace', mode: 'shared', role: 'owner' });

function mount({ keys = [{ key_version: 2, wrapped_key: 'existing-key' }], pages = [[]], conflict = false, pendingMembers = true } = {}) {
  document.body.innerHTML = '<div id="dashboardRoot" data-user-id="owner"></div><section id="sharedConversationSection"><div id="sharedConversationList"></div><div id="incomingSharingInvitations"></div></section><aside id="sharingAccessNotice" hidden><p id="sharingAccessNoticeText"></p><button id="sharingAccessUnlock"></button><button id="sharingAccessRetry"></button></aside>';
  window.getStoredEncryptionKey = jest.fn().mockResolvedValue('owner-local-key');
  window.SharedCrypto = {
    privateKey: jest.fn().mockResolvedValue('owner-private-key'),
    // No browser-only identity key saved in this browser.
    deviceKey: jest.fn().mockResolvedValue(null),
    unwrap: jest.fn(async wrapped => wrapped), wrap: jest.fn(async key => key),
    newKey: jest.fn().mockResolvedValue('locally-generated-key'),
    encrypt: jest.fn(async (key, value) => ({ key, value }))
  };
  let pending = pendingMembers;
  let attempts = 0;
  const contexts = [owner('legacy-one'), owner('legacy-two'), owner('legacy-three'),
    { conversationId: 'recipient-room', mode: 'shared', role: 'participant', membershipStatus: 'active', agentName: 'A colleague' }];
  window.fetch = jest.fn(async (url, options = {}) => {
    if (url === '/api/user/chat-threads') return response(contexts);
    if (url === '/api/user/chat-threads/invitations/incoming') return response([]);
    if (url === '/api/user/shared/identity') return response({ private_key: {} });
    if (url.endsWith('/keys')) {
      attempts++;
      if (conflict && attempts === 1) return response({ error: { message: 'Membership or key changed; refresh before provisioning' } }, 409);
      pending = false;
      if (!keys.length) keys = [{ key_version: 2, wrapped_key: 'server-accepted-key' }];
      return response({ keyVersion: 2 });
    }
    if (url.includes('/messages?after=')) return response(url.endsWith('after=0') ? pages[0] : pages[1] || []);
    if (url.startsWith('/api/user/shared/')) return response({
      room: { key_version: 2, membership_version: pending ? 2 : 3, rotation_required: false, agent_id: 'agent', member: { role: 'owner', status: 'active' } },
      keys,
      members: [{ user_id: 'owner', status: 'active', public_key: {} }, { user_id: 'invitee', status: pending ? 'pending' : 'active', public_key: {} }],
      agentIdentity: { public_key: {} }
    });
    throw new Error('Unexpected request: ' + url);
  });
  window.eval(script);
  window.InPlaceChat.setContext({ mode: 'private', conversationId: 'ordinary-chat', agentId: 'another-agent' });
  return { contexts, attempts: () => attempts, isPending: () => pending };
}

test('owner in a different private chat activates the invitee without switching chats or sharing a local password', async () => {
  const fixture = mount();
  const results = await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
  expect(results[0].status).toBe('fulfilled');
  expect(fixture.isPending()).toBe(false);
  expect(window.InPlaceChat.getContext()).toMatchObject({ mode: 'private', conversationId: 'ordinary-chat' });
  const post = window.fetch.mock.calls.find(([url]) => url.endsWith('/keys'));
  expect(JSON.parse(post[1].body).envelopes).toContainEqual({ principal: 'user:invitee', keyVersion: 2, wrappedKey: 'existing-key' });
  expect(post[1].body).not.toContain('owner-local-key');
  expect(post[1].body).not.toContain('owner-private-key');
});

test('a locked owner gets an actionable notice and a local unlock activates the waiting participant', async () => {
  const fixture = mount();
  window.getStoredEncryptionKey.mockResolvedValue(null);
  const unlockEncryption = jest.fn();
  window.DashboardHelpers = { getEncryptionKey: () => null, unlockEncryption };
  const [locked] = await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
  expect(locked.status).toBe('rejected');
  expect(locked.reason.code).toBe('ENCRYPTION_LOCKED');
  expect(document.getElementById('sharingAccessNotice').hidden).toBe(false);
  expect(document.getElementById('sharingAccessNoticeText').textContent).toContain('Sharing needs your agent encryption password in this browser');
  document.getElementById('sharingAccessUnlock').click();
  expect(unlockEncryption).toHaveBeenCalledTimes(1);
  expect(fixture.isPending()).toBe(true);
  window.getStoredEncryptionKey.mockResolvedValue('owner-local-key');
  const [activated] = await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
  expect(activated.status).toBe('fulfilled');
  expect(fixture.isPending()).toBe(false);
  expect(document.getElementById('sharingAccessNotice').hidden).toBe(true);
  expect(window.InPlaceChat.getContext().conversationId).toBe('ordinary-chat');
});

test('healthy rooms require no owner unlock, while wrong local passwords show a retryable explanation', async () => {
  mount({ pendingMembers: false });
  window.getStoredEncryptionKey.mockResolvedValue(null);
  await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
  expect(window.getStoredEncryptionKey).not.toHaveBeenCalled();
  expect(document.getElementById('sharingAccessNotice').hidden).toBe(true);
  mount();
  window.SharedCrypto.privateKey.mockRejectedValue(new Error('OperationError'));
  const [result] = await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
  // The password is already unlocked, so asking for it again cannot help.
  expect(result.reason.code).toBe('SHARED_IDENTITY_ELSEWHERE');
  expect(result.reason.message).toContain('still locked to the browser where sharing was first set up');
  expect(result.reason.message).toContain('works in any browser');
  expect(result.reason.message).toContain('Recover shared encryption access');
  expect(document.getElementById('sharingAccessUnlock').hidden).toBe(true);
});

test('the recovery phrase in a dashboard error becomes a button that recovers on the dashboard', async () => {
  mount();
  window.SharedCrypto.privateKey.mockRejectedValue(new Error('OperationError'));
  await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
  await new Promise(resolve => setTimeout(resolve, 0));
  const notice = document.getElementById('sharingAccessNoticeText');
  const button = notice.querySelector('button[data-sharing-recover]');
  // /shared redirects to the dashboard in production, so no link may point there.
  expect(notice.querySelector('a')).toBeNull();
  expect(button.type).toBe('button');
  expect(button.textContent).toBe('Recover shared encryption access');
  expect(notice.textContent).toContain('still locked to the browser where sharing was first set up');
  expect(notice.textContent).not.toContain('Shared chats page');
  // Toasts and other late errors get the button too; markup in messages is never parsed.
  const toast = document.createElement('div');
  toast.textContent = '<b>x</b> Use Recover shared encryption access now.';
  document.body.appendChild(toast);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(toast.querySelector('button[data-sharing-recover]')).not.toBeNull();
  expect(toast.querySelector('b')).toBeNull();
  expect(toast.textContent).toBe('<b>x</b> Use Recover shared encryption access now.');
});

function mountRecovery({ confirmed = true, locked = false } = {}) {
  mount();
  window.SharedCrypto.identity = jest.fn().mockResolvedValue({ publicKey: { kty: 'RSA', n: 'new' }, privateKey: 'sealed-new' });
  window.SharedCrypto.privateKey = jest.fn().mockResolvedValue('new-private-key');
  window.confirm = jest.fn(() => confirmed);
  if (locked) window.getStoredEncryptionKey.mockResolvedValue(null);
  const base = window.fetch;
  const recovered = [];
  window.fetch = jest.fn(async (url, options = {}) => {
    if (url === '/api/user/shared') return response({ rooms: [
      { id: 'solo-room', status: 'active', role: 'owner', agent_name: 'HC-test' },
      { id: 'team-room', status: 'active', role: 'participant', agent_name: 'Team agent' },
      { id: 'old-room', status: 'recovering', role: 'owner', agent_name: 'Old' }] });
    if (url === '/api/user/shared/solo-room') return response({ room: {}, members: [{ user_id: 'owner', role: 'owner', status: 'active' }, { user_id: 'guest', role: 'participant', status: 'active' }] });
    if (url === '/api/user/shared/team-room') return response({ room: {}, members: [{ user_id: 'boss', role: 'owner', status: 'active' }, { user_id: 'owner', role: 'participant', status: 'active' }] });
    if (url === '/api/user/shared/identity/recover') { recovered.push(JSON.parse(options.body)); return response({ ok: true }); }
    return base(url, options);
  });
  return { recovered };
}

test('dashboard recovery warns which chats lock, then makes a password-sealed key', async () => {
  const { recovered } = mountRecovery();
  const result = await window.InPlaceChat.recoverSharedIdentity();
  expect(result.error).toBeUndefined();
  const warning = window.confirm.mock.calls[0][0];
  expect(warning).toContain('these 2 shared chats');
  expect(warning).toContain('HC-test (no other manager: stays locked)');
  expect(warning).toMatch(/Team agent(?! \(no other manager)/);
  expect(warning).not.toContain('Old');
  // The new key is sealed with the account password key, never a browser-only key.
  expect(window.SharedCrypto.identity).toHaveBeenCalledWith('owner-local-key', 'user:owner');
  expect(recovered).toEqual([{ publicKey: { kty: 'RSA', n: 'new' }, privateKey: 'sealed-new', confirm: true }]);
  expect(recovered[0]).not.toHaveProperty('accountKey');
  const notice = document.getElementById('sharingAccessNotice');
  expect(notice.hidden).toBe(false);
  expect(document.getElementById('sharingAccessNoticeText').textContent).toContain('Press Try again or Share');
  expect(document.getElementById('sharingAccessNoticeText').textContent).toContain('One older shared chat stays locked');
});

test('recovery started inside the Share dialog shows its outcome there, and it survives the list refresh', async () => {
  // A fresh body detaches the phrase observers of scripts mounted by earlier tests.
  document.documentElement.replaceChild(document.createElement('body'), document.body);
  mountRecovery();
  const dialog = document.createElement('div');
  dialog.id = 'shareExistingChatDialog';
  dialog.innerHTML = '<p id="shareExistingChatStatus" class="text-sm text-slate-300"></p>';
  document.body.appendChild(dialog);
  const status = document.getElementById('shareExistingChatStatus');
  status.textContent = 'Your sharing key is still locked. Use Recover shared encryption access now.';
  await new Promise(resolve => setTimeout(resolve, 0));
  const button = status.querySelector('button[data-sharing-recover]');
  button.click();
  // Let recovery, the list refresh and background key upkeep all finish.
  for (let i = 0; i < 40; i++) await new Promise(resolve => setTimeout(resolve, 0));
  expect(window.fetch.mock.calls.some(([url]) => url === '/api/user/shared/identity/recover')).toBe(true);
  expect(status.textContent).toContain('Done. Your new sharing key works in any browser');
  expect(status.textContent).not.toContain('still locked');
  expect(status.querySelector('button')).toBeNull();
});

test('a recovery outcome in the bottom notice is not hidden by healthy key upkeep', async () => {
  mountRecovery();
  await window.InPlaceChat.recoverSharedIdentity();
  for (let i = 0; i < 40; i++) await new Promise(resolve => setTimeout(resolve, 0));
  await window.InPlaceChat.maintainOwnedAccess([]);
  expect(document.getElementById('sharingAccessNotice').hidden).toBe(false);
  expect(document.getElementById('sharingAccessNoticeText').textContent).toContain('Done.');
});

test('dashboard recovery changes nothing when the warning is cancelled or the password is skipped', async () => {
  const cancelled = mountRecovery({ confirmed: false });
  expect(await window.InPlaceChat.recoverSharedIdentity()).toEqual({ cancelled: true });
  expect(cancelled.recovered).toEqual([]);
  const skipped = mountRecovery({ locked: true });
  window.DashboardHelpers = { unlockEncryption: jest.fn(() => window.dispatchEvent(new Event('encryption:unlock-cancelled'))) };
  const result = await window.InPlaceChat.recoverSharedIdentity();
  expect(result.error.code).toBe('ENCRYPTION_LOCKED');
  expect(window.confirm).not.toHaveBeenCalled();
  expect(skipped.recovered).toEqual([]);
  expect(document.getElementById('sharingAccessNoticeText').textContent).toContain('Nothing was changed');
  delete window.DashboardHelpers;
});

test('a chat paused by recovery does not raise an access notice on every load', async () => {
  mount();
  const base = window.fetch;
  window.fetch = jest.fn(async (url, options = {}) => {
    if (url === '/api/user/shared/paused') return response({ error: { message: 'Shared conversation not found' } }, 404);
    if (url === '/api/user/shared') return response({ rooms: [{ id: 'paused', status: 'recovering' }] });
    return base(url, options);
  });
  const [result] = await window.InPlaceChat.maintainOwnedAccess([owner('paused')]);
  expect(result.status).toBe('fulfilled');
  expect(document.getElementById('sharingAccessNotice').hidden).toBe(true);
});

test('starting to share asks for the encryption password and continues once it is entered', async () => {
  mount();
  window.getStoredEncryptionKey.mockResolvedValue(null);
  const unlockEncryption = jest.fn(() => {
    window.getStoredEncryptionKey.mockResolvedValue('owner-local-key');
    window.dispatchEvent(new Event('encryption:unlocked'));
  });
  window.DashboardHelpers = { getEncryptionKey: () => null, unlockEncryption };
  const modal = document.createElement('div');
  modal.id = 'decryptionPasswordModal';
  document.body.append(modal);
  let layerWhileOpen = null;
  unlockEncryption.mockImplementationOnce(() => {
    // The Share dialog is z-240; the password dialog must sit above it while waiting.
    layerWhileOpen = modal.style.zIndex;
    window.getStoredEncryptionKey.mockResolvedValue('owner-local-key');
    window.dispatchEvent(new Event('encryption:unlocked'));
  });
  await expect(window.InPlaceChat.ensureIdentity()).resolves.toBeUndefined();
  expect(Number(layerWhileOpen)).toBeGreaterThan(240);
  expect(modal.style.zIndex).toBe('');
  expect(unlockEncryption).toHaveBeenCalledTimes(1);
  expect(window.SharedCrypto.privateKey).toHaveBeenCalledWith('owner-local-key', {}, 'user:owner');
});

test('skipping the password prompt stops sharing with a plain explanation', async () => {
  mount();
  window.getStoredEncryptionKey.mockResolvedValue(null);
  const unlockEncryption = jest.fn(() => window.dispatchEvent(new Event('encryption:unlock-cancelled')));
  window.DashboardHelpers = { getEncryptionKey: () => null, unlockEncryption };
  const error = await window.InPlaceChat.ensureIdentity().catch(value => value);
  expect(error.code).toBe('ENCRYPTION_LOCKED');
  expect(error.message).toBe('Nothing was changed because the agent encryption password was not entered. Try again when you have it.');
  expect(error.message).not.toMatch(/locked in this browser|terminal/);
});

test('background access upkeep never opens the password prompt', async () => {
  mount();
  window.getStoredEncryptionKey.mockResolvedValue(null);
  const unlockEncryption = jest.fn();
  window.DashboardHelpers = { getEncryptionKey: () => null, unlockEncryption };
  const [locked] = await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
  expect(locked.reason.code).toBe('ENCRYPTION_LOCKED');
  expect(unlockEncryption).not.toHaveBeenCalled();
});

test('one broken room does not prevent another room from admitting a participant', async () => {
  const fixture = mount();
  const fetch = window.fetch;
  window.fetch = jest.fn(async (url, options) => {
    if (url === '/api/user/shared/broken') return response({ error: { message: 'Conversation unavailable' } }, 404);
    return fetch(url, options);
  });
  const results = await window.InPlaceChat.maintainOwnedAccess([owner('broken'), owner('room')]);
  expect(results.map(item => item.status)).toEqual(['rejected', 'fulfilled']);
  expect(fixture.isPending()).toBe(false);
  expect(document.getElementById('sharingAccessNoticeText').textContent).toContain('Conversation unavailable');
  expect(document.getElementById('sharingAccessUnlock').hidden).toBe(true);
});

test('access maintenance and the unlock listener start before ordinary chat restoration is ready', async () => {
  const start = script.indexOf("root.addEventListener('load', async () => {");
  const end = script.indexOf('    const conversationId =', start);
  const body = script.slice(start + "root.addEventListener('load', async () => {".length, end);
  const listeners = new Map();
  const root = { dashboardReady: false, setInterval: jest.fn().mockReturnValue(1), clearInterval: jest.fn(),
    addEventListener: (name, callback) => listeners.set(name, callback) };
  const refreshList = jest.fn().mockResolvedValue(undefined);
  const startMaintenance = new Function('root', 'document', 'refreshList', 'contextEpoch', `return (async () => {${body}})();`);
  const pendingStartup = startMaintenance(root, document, refreshList, 0);
  expect(root.setInterval).toHaveBeenCalledWith(expect.any(Function), 5000);
  expect(refreshList).toHaveBeenCalledTimes(1);
  listeners.get('encryption:unlocked')();
  expect(refreshList).toHaveBeenCalledTimes(2);
  listeners.get('dashboard:ready')();
  await pendingStartup;
});

test('owned legacy rooms do not duplicate the ordinary agent list, and polling preserves focused recipient rows', async () => {
  mount();
  await window.InPlaceChat.refreshList();
  const list = document.getElementById('sharedConversationList');
  expect(list.children).toHaveLength(1);
  expect(list.textContent).toContain('A colleague');
  expect(list.textContent).not.toContain('Shared by you');
  const button = list.querySelector('button');
  button.focus();
  await window.InPlaceChat.refreshList();
  expect(list.querySelector('button')).toBe(button);
  expect(document.activeElement).toBe(button);
});

test('an older unaccepted invitation still has an explicit Join action in the ordinary chat list', async () => {
  const fixture = mount();
  const invite = { conversationId: 'recipient-room', agentId: 'agent', mode: 'shared', role: 'participant', membershipStatus: 'invited', agentName: 'A colleague' };
  fixture.contexts.splice(0, fixture.contexts.length, invite);
  const fetch = window.fetch;
  window.fetch = jest.fn(async (url, options) => {
    if (url.endsWith('/recipient-room/accept')) {
      invite.membershipStatus = 'pending';
      return response({ status: 'pending' });
    }
    if (url === '/api/user/chat-threads/recipient-room') return response(invite);
    return fetch(url, options);
  });
  const selectChatContext = jest.fn();
  window.DashboardHelpers = { selectChatContext };
  await window.InPlaceChat.refreshList();
  const button = document.querySelector('#sharedConversationList button');
  expect(button.getAttribute('aria-label')).toBe('Join A colleague shared conversation');
  button.click();
  for (let i = 0; i < 40; i++) await new Promise(resolve => setTimeout(resolve, 0));
  for (let i = 0; i < 20 && !selectChatContext.mock.calls.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(window.fetch).toHaveBeenCalledWith('/api/user/shared/recipient-room/accept', expect.objectContaining({ method: 'POST' }));
  expect(selectChatContext).toHaveBeenCalledWith(invite);
  window.history.replaceState({}, '', '/');
});

test('provisioning omits obsolete versions that no longer have retained messages', async () => {
  mount({ keys: [{ key_version: 1, wrapped_key: 'old-key' }, { key_version: 2, wrapped_key: 'existing-key' }],
    pages: [[{ seq: 1, key_version: 1, deleted_at: '2026-10-10' }, { seq: 2, key_version: 2 }]] });
  const [result] = await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
  expect(result.status).toBe('fulfilled');
  const post = window.fetch.mock.calls.find(([url]) => url.endsWith('/keys'));
  expect(JSON.parse(post[1].body).envelopes.every(envelope => envelope.keyVersion === 2)).toBe(true);
});

test('all history pages are checked before activating a new participant', async () => {
  mount({ pages: [Array.from({ length: 200 }, (_, i) => ({ seq: i + 1, key_version: 2 })), [{ seq: 201, key_version: 1 }]] });
  const [result] = await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
  expect(result.status).toBe('rejected');
  expect(result.reason.message).toContain('retained history');
  expect(window.fetch.mock.calls.some(([url]) => url.endsWith('after=200'))).toBe(true);
  expect(window.fetch.mock.calls.some(([url]) => url.endsWith('/keys'))).toBe(false);
});

test('a changed membership snapshot is refreshed and retried instead of leaving the invitee pending', async () => {
  const fixture = mount({ conflict: true });
  const [result] = await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
  expect(result.status).toBe('fulfilled');
  expect(fixture.attempts()).toBe(2);
  expect(fixture.isPending()).toBe(false);
});

test('concurrent background checks share one operation and use server accepted envelopes after initial setup', async () => {
  const fixture = mount({ keys: [] });
  await Promise.all([window.InPlaceChat.maintainOwnedAccess([owner('room')]), window.InPlaceChat.maintainOwnedAccess([owner('room')])]);
  expect(fixture.attempts()).toBe(1);
  expect(await window.InPlaceChat.encryptImportedPayload('room', { text: 'hello' }, 2)).toMatchObject({ key: 'server-accepted-key' });
});

test('the first successful poll clears pending access even when the shared conversation has no messages', async () => {
  const vm = require('vm');
  const dashboard = fs.readFileSync(path.join(__dirname, '../../public/js/dashboard.js'), 'utf8');
  const start = dashboard.indexOf('async function pollMessages(agentId) {');
  const end = dashboard.indexOf('\n  if (isStaleConversationLoad(agentId, null))', start);
  const displayMessages = jest.fn();
  const loadTimeline = jest.fn().mockRejectedValueOnce(new Error('Waiting for an owner')).mockResolvedValue([]);
  const scope = {
    isLoadingMessages: false,
    isLoadingOlderMessages: false,
    activeConversationLoadToken: 1,
    selectedChatContext: { mode: 'shared', conversationId: 'room', agentId: 'agent' },
    window: { InPlaceChat: { loadTimeline } },
    conversationCache: new Map(),
    liveRefreshScrollOptions: () => ({}),
    isStaleConversationLoad: () => false,
    displayMessages,
    console: { warn: jest.fn() }
  };
  vm.createContext(scope);
  vm.runInContext(dashboard.slice(start, end) + '\n}', scope);
  await scope.pollMessages('agent');
  expect(displayMessages).not.toHaveBeenCalled();
  await scope.pollMessages('agent');
  expect(displayMessages).toHaveBeenCalledWith([], false, { agentId: 'agent', conversationId: 'room', requestToken: 1 });
});

test('access activation updates the composer and participant count while preserving a different selected room', () => {
  const vm = require('vm');
  const parser = require('@babel/parser');
  const source = fs.readFileSync(path.join(__dirname, '../../public/js/dashboard.js'), 'utf8');
  const assignment = parser.parse(source).program.body.find(node => node.type === 'ExpressionStatement' && node.expression.type === 'AssignmentExpression' && node.expression.left.object?.name === 'window' && node.expression.left.property?.name === 'DashboardHelpers');
  const handler = assignment.expression.right.properties.find(property => property.key.name === 'refreshSelectedChatContext').value;
  document.body.innerHTML = '<button id="selectedChatContextStatus" hidden><svg aria-hidden="true"></svg><span data-shared-participant-count></span></button>';
  const icon = document.querySelector('#selectedChatContextStatus svg');
  const context = { mode: 'shared', conversationId: 'room', role: 'participant', capabilities: { send: true } };
  const scope = { selectedChatContext: { ...context, capabilities: { send: false } }, updateComposerState: jest.fn(), document };
  vm.createContext(scope);
  const control = parser.parse(source).program.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'updateSharedChatControl');
  vm.runInContext(source.slice(control.start, control.end), scope);
  vm.runInContext('refresh = ' + source.slice(handler.start, handler.end), scope);
  scope.refresh(context, { members: [{ status: 'active' }, { status: 'active' }, { status: 'pending' }], guests: [{ status: 'active' }, { status: 'removed' }] });
  expect(scope.selectedChatContext.capabilities.send).toBe(true);
  expect(scope.updateComposerState).toHaveBeenCalledTimes(1);
  const button = document.getElementById('selectedChatContextStatus');
  expect(button.textContent).toBe('3');
  expect(button.hidden).toBe(false);
  expect(button.getAttribute('aria-label')).toBe('View people and sharing · 3 people');
  expect(button.querySelector('svg')).toBe(icon);
  scope.selectedChatContext = { ...context, conversationId: 'different-room' };
  scope.refresh(context, { members: [{ status: 'active' }] });
  expect(scope.selectedChatContext.conversationId).toBe('different-room');
  expect(scope.updateComposerState).toHaveBeenCalledTimes(1);
  expect(button.textContent).toBe('3');
  scope.updateSharedChatControl({ ...context, role: 'owner' }, { members: [{ status: 'active' }] });
  expect(button.getAttribute('aria-label')).toBe('Manage sharing · 1 person');
  scope.updateSharedChatControl(null);
  expect(button.hidden).toBe(true);
});

test('skipping the dashboard password dialog tells a waiting share to stop', () => {
  const dashboard = fs.readFileSync(path.join(__dirname, '../../public/js/dashboard.js'), 'utf8');
  const skip = dashboard.slice(dashboard.indexOf('const handleSkip = () => {'), dashboard.indexOf('// Attach event listeners', dashboard.indexOf('const handleSkip = () => {')));
  expect(skip).toContain("window.dispatchEvent(new Event('encryption:unlock-cancelled'))");
});

test('clicks that need the sharing key ask for the password; background loading does not', () => {
  const body = name => script.slice(script.indexOf(`async function ${name}(`), script.indexOf('\n  }\n', script.indexOf(`async function ${name}(`)));
  expect(body('sendMessageOnce')).toContain('initializeIdentity({ promptUnlock: true })');
  expect(body('answerQuestion')).toContain('initializeIdentity({ promptUnlock: true })');
  expect(body('loadTimeline')).not.toContain('promptUnlock');
});

test('a sharing key sealed by this browser moves to the password so other browsers can open it', async () => {
  mount();
  const publicKey = { kty: 'RSA', e: 'AQAB', n: 'modulus' };
  const fetch = window.fetch;
  window.fetch = jest.fn(async (url, options) => url === '/api/user/shared/identity' && options?.method !== 'PUT'
    ? response({ private_key: { sealed: 'browser' }, public_key: publicKey }) : fetch(url, options));
  window.SharedCrypto.deviceKey.mockResolvedValue('browser-key');
  window.SharedCrypto.privateKey.mockImplementation(async key => {
    if (key === 'browser-key') return 'owner-private-key';
    if (key === 'owner-local-key' && window.SharedCrypto.encrypt.mock.calls.length) return 'owner-private-key';
    throw new Error('OperationError');
  });
  window.SharedCrypto.decrypt = jest.fn().mockResolvedValue({ ...publicKey, d: 'secret', p: 'p', q: 'q' });
  const [result] = await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
  expect(result.status).toBe('fulfilled');
  expect(window.SharedCrypto.deviceKey).toHaveBeenCalledWith('user:owner', { create: false });
  expect(window.SharedCrypto.encrypt).toHaveBeenCalledWith('owner-local-key', expect.objectContaining({ d: 'secret' }), 'user:owner');
  const reseal = window.fetch.mock.calls.find(([url]) => url === '/api/user/shared/identity/private');
  expect(reseal[1].method).toBe('PUT');
  const body = JSON.parse(reseal[1].body);
  // Only the public half goes in the clear; the private half is sealed with the password key.
  expect(body.publicKey).toEqual(publicKey);
  expect(body.privateKey.key).toBe('owner-local-key');
  expect(JSON.stringify(body.publicKey)).not.toContain('secret');
});

test('a failed move to the password does not stop sharing in this browser', async () => {
  mount();
  const fetch = window.fetch;
  window.fetch = jest.fn(async (url, options) => {
    if (url === '/api/user/shared/identity' && options?.method !== 'PUT') return response({ private_key: {}, public_key: { n: 'modulus' } });
    if (url === '/api/user/shared/identity/private') return response({ error: { message: 'unavailable' } }, 503);
    return fetch(url, options);
  });
  window.SharedCrypto.deviceKey.mockResolvedValue('browser-key');
  window.SharedCrypto.privateKey.mockImplementation(async key => {
    if (key === 'browser-key') return 'owner-private-key';
    if (window.SharedCrypto.encrypt.mock.calls.length) return 'owner-private-key';
    throw new Error('OperationError');
  });
  window.SharedCrypto.decrypt = jest.fn().mockResolvedValue({ n: 'modulus', d: 'secret' });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const [result] = await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
  expect(result.status).toBe('fulfilled');
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
});

test('an old /shared#recover link lands on the dashboard with the Recover button shown, not run', async () => {
  document.documentElement.replaceChild(document.createElement('body'), document.body);
  window.history.replaceState(null, '', '/dashboard#recover');
  const { recovered } = mountRecovery();
  const notice = document.getElementById('sharingAccessNotice');
  const button = notice.querySelector('button[data-sharing-recover]');
  expect(notice.hidden).toBe(false);
  expect(button.textContent).toBe('Recover shared encryption access');
  // Recovery cannot be undone, so the link alone must change nothing.
  expect(window.confirm).not.toHaveBeenCalled();
  expect(recovered).toEqual([]);
  // A reload must not bring the notice back.
  expect(window.location.hash).toBe('');
  // Healthy key upkeep keeps the button on screen.
  await window.InPlaceChat.maintainOwnedAccess([]);
  expect(notice.hidden).toBe(false);
  button.click();
  for (let i = 0; i < 40; i++) await new Promise(resolve => setTimeout(resolve, 0));
  expect(window.confirm).toHaveBeenCalledTimes(1);
  expect(recovered).toHaveLength(1);
  expect(document.getElementById('sharingAccessNoticeText').textContent).toContain('Done.');
});

// Feedback 12-07 13:58: "Access setup … The connection is taking too long"
// stayed on screen with no way to close it.
describe('access notice after a slow connection', () => {
  function slowRoom() {
    const ordinary = window.fetch;
    const realSetTimeout = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms >= 15000 ? 0 : ms, ...args);
    window.fetch = jest.fn((url, options = {}) => (url === '/api/user/shared/room'
      ? new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))))
      : ordinary(url, options)));
    return () => { window.fetch = ordinary; window.setTimeout = realSetTimeout; };
  }

  test('one slow pass shows nothing; a repeat shows a notice that can be closed and stays closed', async () => {
    mount({ pendingMembers: false });
    const restore = slowRoom();
    const notice = document.getElementById('sharingAccessNotice');
    const [first] = await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
    expect(first.reason.code).toBe('REQUEST_TIMEOUT');
    expect(notice.hidden).toBe(true);
    await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
    expect(notice.hidden).toBe(false);
    expect(document.getElementById('sharingAccessNoticeText').textContent).toContain('taking too long');
    const close = notice.querySelector('button[data-sharing-notice-close]');
    expect(close.getAttribute('aria-label')).toBe('Close this notice');
    close.click();
    expect(notice.hidden).toBe(true);
    await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
    expect(notice.hidden).toBe(true);
    restore();
    await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
    expect(notice.hidden).toBe(true);
  });

  test('a different problem shows again after an earlier notice was closed', async () => {
    mount({ pendingMembers: false });
    const restore = slowRoom();
    await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
    await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
    const notice = document.getElementById('sharingAccessNotice');
    notice.querySelector('button[data-sharing-notice-close]').click();
    restore();
    mount();
    window.getStoredEncryptionKey.mockResolvedValue(null);
    window.DashboardHelpers = { getEncryptionKey: () => null, unlockEncryption: jest.fn() };
    await window.InPlaceChat.maintainOwnedAccess([owner('room')]);
    expect(document.getElementById('sharingAccessNotice').hidden).toBe(false);
    expect(document.getElementById('sharingAccessNoticeText').textContent).toContain('Sharing needs your agent encryption password');
  });
});

// Feedback 12-07 13:22: side chats read and write the shared room they are
// given without switching the main chat.
test('side chat helpers read a room tail and send text without changing the main chat', async () => {
  mount({ pendingMembers: false });
  const ordinary = window.fetch;
  const posted = [];
  window.SharedCrypto.decrypt = jest.fn(async (key, payload) => payload);
  window.fetch = jest.fn(async (url, options = {}) => {
    if (url.startsWith('/api/user/shared/room/messages?before=')) return response([
      { id: 'm2', seq: 2, sender_agent_id: 'agent', key_version: 2, payload: { text: 'Done.' }, created_at: '2026-12-07T13:13:56Z', recipient_principals: [] },
      { id: 'm1', seq: 1, sender_user_id: 'owner', key_version: 2, payload: { text: 'ping', files: [{ name: 'a.png' }] }, created_at: '2026-12-07T13:12:13Z', agent_read_at: '2026-12-07T13:12:20Z', recipient_principals: [] }
    ]);
    if (url === '/api/user/shared/room/messages' && options.method === 'POST') { posted.push(JSON.parse(options.body)); return response({ ok: true }); }
    return ordinary(url, options);
  });
  const context = { ...owner('room'), capabilities: { read: true, send: true } };
  const tail = await window.InPlaceChat.readRoomTail(context);
  expect(tail.map(m => [m.messageId, m.type, m.content, m.readAt])).toEqual([
    ['m1', 'user_message', 'ping\n\n📎 a.png (open the main chat to download)', '2026-12-07T13:12:20Z'],
    ['m2', 'agent_message', 'Done.', null]
  ]);
  await window.InPlaceChat.sendRoomText(context, '  hello  ');
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({ keyVersion: 2, addressedTo: [], fileIds: [] });
  expect(posted[0].audience).toBeUndefined();
  expect(window.SharedCrypto.encrypt).toHaveBeenLastCalledWith('existing-key', { text: 'hello', files: [] }, 'room:2');
  expect(window.InPlaceChat.getContext()).toMatchObject({ mode: 'private', conversationId: 'ordinary-chat' });
});
