/** @jest-environment jsdom */
// Someone viewing an agent another account shared with them must not see or
// change its provider, model, permission or agent-to-agent settings. Only the
// agent's owner controls those.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const dashboard = fs.readFileSync(path.join(__dirname, '../../public/js/dashboard.js'), 'utf8');
const multiChat = fs.readFileSync(path.join(__dirname, '../../public/js/multi-chat.js'), 'utf8');

function topLevelFunction(name) {
  const start = dashboard.search(new RegExp(`\\n(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`missing ${name}`);
  const end = dashboard.indexOf('\n}\n', start);
  return dashboard.slice(start, end + 3);
}

const participant = { mode: 'shared', role: 'participant', conversationId: 'room', agentId: 'agent' };
const manager = { ...participant, role: 'manager' };
const owner = { ...participant, role: 'owner' };

function mountHeader() {
  document.body.innerHTML = `
    <div id="messageInputArea" class="message-input--config-open">
      <div id="mobileAgentStatusStrip"><span id="mobileConfigProvider">Claude</span><span id="mobileConfigPermissions">Full auto</span></div>
      <div id="agentConfigContainer"><div id="agentConfigDropdown"></div></div>
    </div>
    <div id="interAgentStatsInline"></div>
    <button id="pinToSideBtn"><span class="pin-chat-label"></span></button>`;
}

function sandboxFor(context, extra = {}) {
  const sandbox = {
    document, console, selectedChatContext: context, selectedAgentId: 'agent', selectedAgentName: 'peer-desk',
    _configRequestId: 0, getResolvedSelectedAgentName: () => 'peer-desk',
    fetch: jest.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })),
    shouldSuppressPinControlsForMobile: () => false, isMcpAgent: () => false, window: {}, ...extra
  };
  vm.createContext(sandbox);
  for (const name of ['isCollaboratorChatView', 'hideAgentConfigForCollaborator', 'loadAgentConfig',
    'loadInterAgentStats', 'updateMainPinButtonState', 'pinChatToSidePanel']) {
    vm.runInContext(topLevelFunction(name), sandbox);
  }
  return sandbox;
}

afterEach(() => { document.body.innerHTML = ''; });

test.each([['participant', participant], ['manager', manager]])('a %s never loads or sees the owner agent settings', async (_label, context) => {
  mountHeader();
  const sandbox = sandboxFor(context);
  await sandbox.loadAgentConfig();
  await sandbox.loadInterAgentStats();
  // A same-named agent in this account would otherwise load (and save) the wrong settings.
  expect(sandbox.fetch).not.toHaveBeenCalled();
  expect(document.getElementById('mobileAgentStatusStrip').classList.contains('hidden')).toBe(true);
  expect(document.getElementById('agentConfigDropdown').classList.contains('hidden')).toBe(true);
  expect(document.getElementById('interAgentStatsInline').classList.contains('hidden')).toBe(true);
  expect(document.getElementById('messageInputArea').classList.contains('message-input--config-open')).toBe(false);
});

test('a collaborator cannot pin the shared agent into a side tile with its own settings menu', () => {
  mountHeader();
  const openSidePanel = jest.fn();
  const sandbox = sandboxFor(participant, { window: { MultiChatManager: { openSidePanel, isOpen: () => false } } });
  sandbox.updateMainPinButtonState();
  expect(document.getElementById('pinToSideBtn').classList.contains('hidden')).toBe(true);
  expect(sandbox.pinChatToSidePanel('agent', 'peer-desk')).toBe(false);
  expect(openSidePanel).not.toHaveBeenCalled();
});

test('the owner of a shared chat still loads and can pin their own agent', async () => {
  mountHeader();
  const openSidePanel = jest.fn();
  const sandbox = sandboxFor(owner, { window: { MultiChatManager: { openSidePanel, isOpen: () => true } } });
  await sandbox.loadAgentConfig();
  expect(sandbox.fetch).toHaveBeenCalledWith('/dashboard/config?agentName=peer-desk');
  sandbox.updateMainPinButtonState();
  expect(document.getElementById('pinToSideBtn').classList.contains('hidden')).toBe(false);
  expect(sandbox.pinChatToSidePanel('agent', 'peer-desk')).toBe(true);
});

test('holding Send in a shared chat does not open the run settings (provider, approval, sandbox)', () => {
  const sandbox = { selectedChatContext: participant, document: { getElementById: jest.fn() } };
  vm.runInNewContext(topLevelFunction('openScheduleMessageActions'), sandbox);
  sandbox.openScheduleMessageActions();
  expect(sandbox.document.getElementById).not.toHaveBeenCalled();
  const hold = dashboard.slice(dashboard.indexOf("userMessageSendButton.addEventListener('pointerdown'"),
    dashboard.indexOf('holdTimer = setTimeout', dashboard.indexOf("userMessageSendButton.addEventListener('pointerdown'")));
  expect(hold).toMatch(/selectedChatContext\?\.mode === 'shared'\) return;/);
});

test('a side tile for an agent this account does not own hides its settings instead of showing Codex defaults', () => {
  const loader = multiChat.slice(multiChat.indexOf('async function loadConfig()'), multiChat.indexOf("applyConfigDisplay('codex', 'default');"));
  expect(loader).toMatch(/res\.status === 404[\s\S]*configContainer\.hidden = true;[\s\S]*return;/);
});

test.each([[participant, true], [owner, false]])('the agent header menu keeps owner actions for the owner only (%o)', (context, collaborator) => {
  document.body.innerHTML = `
    <div id="agentHeaderInfo"><span id="name">peer-desk</span></div>
    <div id="agentContextMenu" class="hidden">
      <button id="shareAgentFromContextMenu">Share this agent</button>
      <button id="copyAgentNameBtn">Copy name</button>
      <button data-open-agent-brief>Identity &amp; goals</button>
      <button id="updateAgentBtn" class="hidden" hidden>Update</button>
      <button id="clearConversationBtn" class="flex">Clear</button>
      <button id="hideAllMessagesBtn" class="flex">Hide all</button>
      <button id="archiveAgentBtn" class="flex">Archive</button>
      <button id="deleteAgentBtn" class="flex">Delete</button>
    </div>`;
  const refreshAgentActionStats = jest.fn();
  const sandbox = {
    document, window, console, selectedAgentId: 'agent', selectedAgentType: 'standard', selectedChatContext: context,
    setupAgentCliMenuButtons: () => {}, findCachedAgentRecord: () => null, hideFloatingAgentMenu: () => {},
    updateAgentCliMenuButton: (id) => { const b = document.getElementById(id); b.classList.remove('hidden'); b.hidden = false; },
    refreshAgentActionStats, resolveAgentStatsMetadata: () => ({})
  };
  vm.createContext(sandbox);
  vm.runInContext(topLevelFunction('isCollaboratorChatView'), sandbox);
  try { vm.runInContext(topLevelFunction('setupCopyButtons') + '\nsetupCopyButtons();', sandbox); } catch (_) { /* later, unrelated wiring needs more globals */ }
  document.getElementById('name').dispatchEvent(new MouseEvent('click', { bubbles: true }));
  const menu = document.getElementById('agentContextMenu');
  expect(menu.classList.contains('hidden')).toBe(false);
  const shown = [...menu.querySelectorAll('button')].filter(b => !b.hidden && !b.classList.contains('hidden')).map(b => b.textContent);
  expect(shown).toEqual(collaborator ? ['Copy name']
    : ['Share this agent', 'Copy name', 'Identity & goals', 'Update', 'Clear', 'Hide all', 'Archive', 'Delete']);
  expect(refreshAgentActionStats).toHaveBeenCalledTimes(collaborator ? 0 : 1);
});
