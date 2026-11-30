// Native Windows agents share by running the published shared-runner bundle
// in-process, with the native provider invoke in place of the Bash runner.
// All keys, tokens and IDs here are synthetic fixtures.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { generateSharedRunnerBundle } = require('../../src/shared/bundle');
const {
  nativeRunConfig, checkSharedFiles, readSharedExport, sharedTurnFolder, canWriteSharedFiles, sharedSuffix, connectSharing, releasePrivateExecution, makeBridge, providerArgs, loadSharing, diagnose
} = require('../../scripts/windows-agent-runner');

let dir, sharing;
beforeAll(() => {
  // Load the exact bytes Windows downloads, as Windows would see the platform.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-sharing-'));
  fs.writeFileSync(path.join(dir, 'shared-runner.js'), generateSharedRunnerBundle());
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try { sharing = loadSharing(path.join(dir, 'shared-runner.js')); }
  finally { Object.defineProperty(process, 'platform', platform); }
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function fixture({ enabled = true, identityStatus = 200, allowEdits = false, providers = ['codex'] } = {}) {
  const state = {
    version: 1, baseUrl: 'https://example.test', agentName: 'Windows Fixture', agentId: crypto.randomUUID(),
    token: 'agt_fixture', key: crypto.randomBytes(32).toString('base64'), history: {}, pending: null,
    native: { project: dir, directory: dir, providers, defaultProvider: providers[0], allowEdits,
      current: { model_provider: 'codex', model: 'default', approval_mode: 'suggest', sandbox_mode: 'read-only' } }
  };
  const calls = [];
  const fetchImpl = jest.fn(async (url, options = {}) => {
    const route = String(url).replace(state.baseUrl, '');
    calls.push({ route, method: options.method || 'GET', headers: options.headers || {}, body: options.body ? JSON.parse(options.body) : undefined });
    const reply = (json, status = 200) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
    if (route === '/api/agent/sharing-status') return reply({ enabled });
    if (route === '/api/agent/shared/identity' && (options.method || 'GET') === 'GET') {
      return identityStatus === 200 ? reply({ agentId: state.agentId, identity: null }) : reply({ error: { message: 'Unavailable' } }, identityStatus);
    }
    if (route.startsWith('/api/agent/encryption-samples')) return reply({ samples: [] });
    return reply({});
  });
  return { state, calls, fetchImpl };
}

describe('native run settings', () => {
  test('shared-room and private choices cannot widen the local ceiling', () => {
    const local = { providers: ['codex', 'claude'], defaultProvider: 'codex', allowEdits: false };
    const base = { model_provider: 'codex', model: 'default', approval_mode: 'suggest', sandbox_mode: 'read-only' };
    expect(nativeRunConfig(local, base, { sandbox_mode: 'workspace-write', approval_mode: 'full-auto' }))
      .toMatchObject({ sandbox_mode: 'read-only', approval_mode: 'suggest' });
    expect(nativeRunConfig({ ...local, allowEdits: true }, base, { model_provider: 'claude', approval_mode: 'bypassPermissions' }))
      .toMatchObject({ model_provider: 'claude', approval_mode: 'auto-edit' });
    expect(nativeRunConfig(local, base, { model_provider: 'default', model: 'gpt-x' })).toMatchObject({ model_provider: 'codex', model: 'gpt-x' });
    // Anything still outside the ceiling is refused before a provider starts.
    expect(() => providerArgs('gemini', nativeRunConfig(local, base, { model_provider: 'gemini' }), local, 'unused')).toThrow('not approved');
    expect(() => providerArgs('codex', nativeRunConfig(local, base, { sandbox_mode: 'danger-full-access' }), local, 'unused')).toThrow('Unrestricted');
    expect(base).toEqual({ model_provider: 'codex', model: 'default', approval_mode: 'suggest', sandbox_mode: 'read-only' });
  });
});

describe('shared reply files', () => {
  let project, local, base;
  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-shared-files-'));
    local = { project, allowEdits: true };
    base = path.join(project, '.jetspace-shared-files');
  });
  afterEach(() => fs.rmSync(project, { recursive: true, force: true }));

  test('each turn gets a fresh folder, ignored by git, and week-old folders are pruned', () => {
    const old = sharedTurnFolder(local);
    fs.writeFileSync(path.join(old, 'old.txt'), 'old');
    const week = Date.now() / 1000 - 8 * 86400;
    fs.utimesSync(old, week, week);
    const folder = sharedTurnFolder(local);
    expect(path.dirname(folder)).toBe(base);
    expect(folder).not.toBe(old);
    expect(fs.readFileSync(path.join(base, '.gitignore'), 'utf8')).toBe('*\n');
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(folder)).toBe(true);
  });

  test('refuses a shared files folder that is a link', () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-shared-elsewhere-'));
    try {
      fs.symlinkSync(elsewhere, base);
      expect(() => sharedTurnFolder(local)).toThrow('link');
    } finally { fs.rmSync(elsewhere, { recursive: true, force: true }); }
  });

  test('reads a regular file saved directly in a turn folder', () => {
    const folder = sharedTurnFolder(local);
    fs.writeFileSync(path.join(folder, 'report.txt'), 'Quarterly numbers');
    expect(readSharedExport(path.join(folder, 'report.txt'), base).toString()).toBe('Quarterly numbers');
  });

  test('refuses files outside a turn folder, links, hard links, empty and oversized files', () => {
    const folder = sharedTurnFolder(local);
    const secret = path.join(project, 'secret.txt');
    fs.writeFileSync(secret, 'owner secret');
    fs.mkdirSync(path.join(folder, 'nested'));
    fs.writeFileSync(path.join(folder, 'nested', 'a.txt'), 'nested');
    fs.writeFileSync(path.join(base, 'loose.txt'), 'loose');
    fs.symlinkSync(secret, path.join(folder, 'symlink.txt'));
    fs.linkSync(secret, path.join(folder, 'hardlink.txt'));
    fs.writeFileSync(path.join(folder, 'empty.txt'), '');
    const big = path.join(folder, 'big.bin');
    fs.writeFileSync(big, '');
    fs.truncateSync(big, 20 * 1000 * 1000 + 1);
    const refuse = (file, message) => expect(() => readSharedExport(file, base)).toThrow(message);
    refuse(secret, 'not saved directly');
    refuse(path.join(folder, 'nested', 'a.txt'), 'not saved directly');
    refuse(path.join(base, 'loose.txt'), 'not saved directly');
    refuse(path.join(folder, '..', '..', 'secret.txt'), 'not saved directly');
    refuse('report.txt', 'not absolute');
    refuse(path.join(folder, 'symlink.txt'), 'not a regular file');
    refuse(path.join(folder, 'hardlink.txt'), 'linked to another file');
    refuse(path.join(folder, 'empty.txt'), 'empty');
    refuse(big, 'larger than 20 MB');
  });

  test('refuses a turn folder that is a link to another folder', () => {
    fs.mkdirSync(base);
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-shared-elsewhere-'));
    try {
      fs.writeFileSync(path.join(elsewhere, 'id.txt'), 'outside');
      const linked = path.join(base, crypto.randomUUID());
      fs.symlinkSync(elsewhere, linked);
      expect(() => readSharedExport(path.join(linked, 'id.txt'), base)).toThrow('link');
    } finally { fs.rmSync(elsewhere, { recursive: true, force: true }); }
  });

  test('keeps valid files, drops the rest with a reason, and keeps the text', () => {
    const folder = sharedTurnFolder(local);
    fs.writeFileSync(path.join(folder, 'chart.png'), 'png-bytes');
    fs.writeFileSync(path.join(folder, 'notes.md'), '# Notes');
    const output = JSON.stringify({ replies: [{ text: 'Here you go', audience: { mode: 'all' }, files: [
      { path: path.join(folder, 'chart.png'), name: 'chart.png', type: 'image/png' },
      { path: 'notes.md', name: 'notes.md' },
      { path: path.join(project, 'secret.txt'), name: 'secret.txt' }
    ] }] });
    const reply = JSON.parse(checkSharedFiles(output, folder, base)).replies[0];
    expect(reply.files).toEqual([
      { path: path.join(folder, 'chart.png'), name: 'chart.png', type: 'image/png' },
      { path: path.join(folder, 'notes.md'), name: 'notes.md' }
    ]);
    expect(reply.audience).toEqual({ mode: 'all' });
    expect(reply.text).toBe('Here you go\n\n("secret.txt" was not attached: it was not saved directly in the shared files folder.)');
  });

  test('a file in another turn folder is not sent with this turn', () => {
    const earlier = sharedTurnFolder(local);
    fs.writeFileSync(path.join(earlier, 'old.txt'), 'old');
    const folder = sharedTurnFolder(local);
    const output = JSON.stringify({ replies: [{ text: 'Old file', files: [{ path: path.join(earlier, 'old.txt') }] }] });
    expect(JSON.parse(checkSharedFiles(output, folder, base)).replies[0].files).toEqual([]);
  });

  test('without a folder, files are dropped with the reason; plain and file-free replies are unchanged', () => {
    const fenced = 'Done.\n```json\n{"replies":[{"text":"Two","files":[{"path":"a"},{"path":"b"}]}]}\n```';
    const reply = JSON.parse(checkSharedFiles(fenced, null, base)).replies[0];
    expect(reply.files).toEqual([]);
    expect(reply.text).toContain('"a" was not attached: this turn has no file-write permission on this computer; "b" was not attached');
    expect(checkSharedFiles('Just text', null, base)).toBe('Just text');
    const clean = '{"replies":[{"text":"Hi","files":[]}]}';
    expect(checkSharedFiles(clean, null, base)).toBe(clean);
  });

  test('output the bundle would refuse for review is left unchanged, so recipients are never dropped', () => {
    const files = '"files":[{"path":"a.txt"}]';
    const outerAudience = 'Reply for the owner only: "audience":{"mode":"owner"}\n```json\n{"replies":[{"text":"Hi",' + files + '}]}\n```';
    expect(checkSharedFiles(outerAudience, null, base)).toBe(outerAudience);
    const twoBlocks = 'See ```code```\n```json\n{"replies":[{"text":"Hi",' + files + '}]}\n```';
    expect(checkSharedFiles(twoBlocks, null, base)).toBe(twoBlocks);
    // The bundle still refuses it, rather than sending it to everyone.
    const runner = Object.create(sharing.SharedRunner.prototype);
    expect(() => runner.parseOutput(outerAudience, { messages: [], context: { contextVersion: 2 } })).toThrow('output retained for review');
  });

  test('existing project images are copied into the turn folder and sent', () => {
    const folder = sharedTurnFolder(local);
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(2048)]);
    fs.mkdirSync(path.join(project, 'photos', '2026'), { recursive: true });
    fs.writeFileSync(path.join(project, 'photos', '2026', '101751.jpg'), jpeg);
    fs.writeFileSync(path.join(project, 'logo.PNG'), 'png-bytes');
    const output = JSON.stringify({ replies: [{ text: 'Here is the image', audience: { mode: 'all' }, files: [
      { path: 'photos/2026/101751.jpg' }, { path: 'logo.PNG', name: 'Logo' }, { path: path.join(project, 'photos', '2026', '101751.jpg') }] }] });
    const reply = JSON.parse(checkSharedFiles(output, folder, base, undefined, { root: project, excluded: [] })).replies[0];
    expect(reply.text).toBe('Here is the image');
    expect(reply.audience).toEqual({ mode: 'all' });
    expect(reply.files).toHaveLength(3);
    expect(reply.files[0]).toEqual({ path: path.join(folder, '101751.jpg'), name: '101751.jpg', type: 'image/jpeg' });
    expect(reply.files[1]).toEqual({ path: path.join(folder, 'logo.PNG'), name: 'Logo', type: 'image/png' });
    // A second copy with the same name gets its own file.
    expect(path.dirname(reply.files[2].path)).toBe(folder);
    expect(reply.files[2].path).not.toBe(reply.files[0].path);
    for (const file of reply.files) expect(readSharedExport(file.path, base).length).toBeGreaterThan(0);
    expect(readSharedExport(reply.files[0].path, base).equals(jpeg)).toBe(true);
    // The original stays where it was.
    expect(fs.existsSync(path.join(project, 'photos', '2026', '101751.jpg'))).toBe(true);
  });

  test('project copies refuse non-images, hidden or runner folders, links and paths outside the project', () => {
    const folder = sharedTurnFolder(local);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-shared-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'outside.png'), 'outside');
      fs.writeFileSync(path.join(project, 'secret.txt'), 'owner secret');
      fs.mkdirSync(path.join(project, '.git'));
      fs.writeFileSync(path.join(project, '.git', 'shot.png'), 'hidden');
      fs.mkdirSync(path.join(project, 'state'));
      fs.writeFileSync(path.join(project, 'state', 'qr.png'), 'runner');
      fs.symlinkSync(outside, path.join(project, 'linked'));
      fs.symlinkSync(path.join(outside, 'outside.png'), path.join(project, 'alias.png'));
      fs.writeFileSync(path.join(project, 'real.png'), 'real');
      fs.linkSync(path.join(project, 'real.png'), path.join(project, 'hard.png'));
      fs.writeFileSync(path.join(project, 'empty.png'), '');
      const earlier = sharedTurnFolder(local);
      fs.writeFileSync(path.join(earlier, 'old.png'), 'old');
      const files = [
        { path: 'secret.txt' }, { path: '.git/shot.png' }, { path: 'state/qr.png' }, { path: 'linked/outside.png' },
        { path: 'alias.png' }, { path: 'hard.png' }, { path: 'empty.png' }, { path: path.join(outside, 'outside.png') },
        { path: '../outside.png' }, { path: path.join(earlier, 'old.png') }, { path: 'missing.png' }];
      const reply = JSON.parse(checkSharedFiles(JSON.stringify({ replies: [{ text: 'Try', files }] }), folder, base, undefined,
        { root: project, excluded: [path.join(project, 'state')] })).replies[0];
      expect(reply.files).toEqual([]);
      for (const [name, reason] of [['secret.txt', 'it was not found'], ['shot.png', 'hidden or protected folder'], ['qr.png', 'hidden or protected folder'],
        ['outside.png', 'link or shortcut'], ['alias.png', 'link or shortcut'], ['hard.png', 'linked to another file'], ['empty.png', 'it is empty'],
        ['old.png', 'hidden or protected folder'], ['missing.png', 'it was not found']]) {
        expect(reply.text).toMatch(new RegExp(`"${name}" was not attached: [^;]*${reason}`));
      }
      // Both the absolute outside path and ../outside.png.
      expect(reply.text.split('"outside.png" was not attached: it is not in the project folder')).toHaveLength(3);
      expect(reply.text).not.toContain(outside);
      expect(reply.text).not.toContain(project);
      expect(fs.readdirSync(folder)).toEqual([]);
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });

  test('files are offered only in modes that let the provider write', () => {
    expect(canWriteSharedFiles({ allowEdits: false }, { model_provider: 'codex', sandbox_mode: 'workspace-write' })).toBe(false);
    expect(canWriteSharedFiles({ allowEdits: true }, { model_provider: 'codex', sandbox_mode: 'workspace-write' })).toBe(true);
    expect(canWriteSharedFiles({ allowEdits: true }, { model_provider: 'codex', sandbox_mode: 'read-only' })).toBe(false);
    expect(canWriteSharedFiles({ allowEdits: true }, { model_provider: 'claude', approval_mode: 'auto-edit' })).toBe(true);
    expect(canWriteSharedFiles({ allowEdits: true }, { model_provider: 'claude', approval_mode: 'default' })).toBe(false);
    expect(sharedSuffix('C:\\p\\.jetspace-shared-files\\t')).toContain('save it directly in C:\\p\\.jetspace-shared-files\\t');
    // Existing project images can be listed by project path, with or without a folder.
    expect(sharedSuffix('C:\\p\\.jetspace-shared-files\\t')).toContain('list its path relative to the project folder');
    expect(sharedSuffix(null)).not.toContain('relative to the project folder');
    expect(sharedSuffix(null)).toContain('leave "files" empty');
    expect(sharedSuffix('C:\\p\\.jetspace-shared-files\\t')).toContain('do not copy it');
    expect(sharedSuffix(null)).toContain('single JSON object with no other text or code blocks');
  });
});

describe('sharing connection', () => {
  test('the downloaded bundle loads on Windows and the doctor checks it is installed', () => {
    expect(typeof sharing.SharedRunner).toBe('function');
    expect(loadSharing(path.join(dir, 'missing.js'))).toBeNull();
    const report = diagnose(dir, { resolve: () => ({ command: 'codex', prefix: [] }), verify: () => {} });
    expect(report.checks.find(check => check.label === 'Installed shared-runner.js').ok).toBe(true);
  });

  test('registers a trusted runtime with the existing token, so the sharing switch can turn on', async () => {
    const f = fixture();
    const bridge = makeBridge(f.state, null, { fetchImpl: f.fetchImpl });
    const runner = await connectSharing(f.state, bridge, sharing, { fetchImpl: f.fetchImpl });
    expect(runner).not.toBeNull();
    const registration = f.calls.find(call => call.route === '/api/agent/shared/runtime');
    expect(registration.body).toMatchObject({ protocol: 2, executionMode: 'trusted', followsAgentConfig: true,
      profiles: [{ provider: 'codex', model: 'default' }] });
    expect(registration.headers['x-agent-token']).toBe('agt_fixture');
    expect(registration.headers['x-shared-runtime']).toBe(f.state.shared.runtimeId);
    expect(f.calls.some(call => call.route.includes('/enroll'))).toBe(false);
    expect(JSON.stringify(registration.body)).not.toContain('jetspace-native-windows');
    expect(f.state.shared.identity.publicKey).toBeTruthy();
  });

  test('stays private-only when the server has sharing off or sharing fails to start', async () => {
    const off = fixture({ enabled: false });
    const offBridge = makeBridge(off.state, null, { fetchImpl: off.fetchImpl });
    const offFetch = offBridge.fetch;
    expect(await connectSharing(off.state, offBridge, sharing, { fetchImpl: off.fetchImpl })).toBeNull();
    expect(offBridge.fetch).toBe(offFetch);
    expect(off.calls.some(call => call.route.startsWith('/api/agent/shared/'))).toBe(false);

    const broken = fixture({ identityStatus: 500 });
    const bridge = makeBridge(broken.state, null, { fetchImpl: broken.fetchImpl });
    const original = bridge.fetch;
    await expect(connectSharing(broken.state, bridge, sharing, { fetchImpl: broken.fetchImpl })).rejects.toThrow();
    // The private listener keeps its native provider hook.
    expect(bridge.fetch).toBe(original);
    expect(bridge.stopped).toBeFalsy();
  });

  test('private turns run the native provider with this message overrides clamped', async () => {
    const f = fixture();
    const invoke = jest.fn(async () => 'Private reply');
    const bridge = makeBridge(f.state, null, { fetchImpl: f.fetchImpl });
    const runner = await connectSharing(f.state, bridge, sharing, { fetchImpl: f.fetchImpl, invoke });
    f.state.pending = { message: { runOverrides: { sandbox_mode: 'workspace-write', approval_mode: 'bypassPermissions' } } };
    runner.privateProfile = runner.profile({ model_provider: 'codex', model: 'default', sandbox_mode: 'read-only', approval_mode: 'suggest' });
    const response = await bridge.fetch('http://127.0.0.1:8642/v1/chat/completions', { body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] }), signal: new AbortController().signal });
    expect((await response.json()).choices[0].message.content).toBe('Private reply');
    const [, messages, , options] = invoke.mock.calls[0];
    expect(messages).toEqual([{ role: 'user', content: 'Hi' }]);
    expect(options).toEqual({ shared: false, config: expect.objectContaining({ sandbox_mode: 'read-only', approval_mode: 'suggest', model_provider: 'codex' }) });
  });

  test('shared turns use the room choice within the ceiling and send files from the turn folder', async () => {
    const f = fixture({ allowEdits: true, providers: ['codex', 'claude'] });
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-shared-turn-'));
    f.state.native.project = project;
    const invoke = jest.fn(async (state, messages, signal, options) => {
      fs.writeFileSync(path.join(options.sharedFolder, 'result.txt'), 'shared result bytes');
      return JSON.stringify({ replies: [{ text: 'Shared answer', files: [
        { path: path.join(options.sharedFolder, 'result.txt'), name: 'result.txt', type: 'text/plain' }, { path: path.join(project, 'secret.txt') },
        { path: 'missing.txt' }] }] });
    });
    const uploads = [];
    const fetchImpl = async (url, options = {}) => {
      if (String(url).endsWith('/files') && options.method === 'POST') {
        uploads.push(Buffer.from(await options.body.get('file').arrayBuffer()));
        return new Response('{}', { status: 200 });
      }
      return f.fetchImpl(url, options);
    };
    try {
      const bridge = makeBridge(f.state, null, { fetchImpl });
      const runner = await connectSharing(f.state, bridge, sharing, { fetchImpl, invoke });
      const taskId = crypto.randomUUID();
      f.state.shared.pending = { batch: { id: taskId } };
      const context = { contextVersion: 2, execution: { mode: 'trusted', connectorId: runner.runtimeId }, conversation: { id: 'room-1' }, request: { taskId } };
      const profile = runner.managedProfile({ model_provider: 'claude', model: 'claude-fixture', approval_mode: 'bypassPermissions', sandbox_mode: 'workspace-write' });
      const output = await runner.invoke(profile, [{ role: 'user', content: 'Shared prompt' }], 'room-1', new AbortController().signal, context);
      const options = invoke.mock.calls[0][3];
      expect(options).toEqual({ shared: true, sharedFolder: expect.any(String), config: expect.objectContaining({ model_provider: 'claude', model: 'claude-fixture', approval_mode: 'auto-edit' }) });
      expect(path.dirname(options.sharedFolder)).toBe(path.join(project, '.jetspace-shared-files'));
      const reply = JSON.parse(output).replies[0];
      expect(reply.files).toEqual([{ path: path.join(options.sharedFolder, 'result.txt'), name: 'result.txt', type: 'text/plain' }]);
      expect(reply.text).toContain('"secret.txt" was not attached: it was not saved directly');
      // System errors are not shown to the room; they can contain local paths.
      expect(reply.text).toContain('"missing.txt" was not attached: it was not found');
      expect(reply.text).not.toContain(project);
      // Delivery reads the file with the Windows reader and uploads it encrypted.
      const key = await crypto.webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const uploaded = await runner.upload('room-1', 1, key, { ...reply.files[0], id: crypto.randomUUID() }, profile);
      expect(uploaded).toMatchObject({ name: 'result.txt', type: 'text/plain' });
      const plain = await crypto.webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: uploads[0].subarray(0, 12), additionalData: Buffer.from('room-1:1') }, key, uploads[0].subarray(12));
      expect(Buffer.from(plain).toString()).toBe('shared result bytes');
      await expect(runner.upload('room-1', 1, key, { path: path.join(project, 'elsewhere.txt'), id: crypto.randomUUID() }, profile)).rejects.toThrow('not saved directly');
    } finally { fs.rmSync(project, { recursive: true, force: true }); }
  });

  test('read-only shared turns get no folder and their files are dropped with the reason', async () => {
    const f = fixture({ allowEdits: false });
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-shared-readonly-'));
    f.state.native.project = project;
    fs.writeFileSync(path.join(project, 'photo.jpg'), 'jpeg-bytes');
    const invoke = jest.fn(async () => JSON.stringify({ replies: [{ text: 'Answer', files: [{ path: 'report.txt' }, { path: 'photo.jpg' }] }] }));
    try {
      const bridge = makeBridge(f.state, null, { fetchImpl: f.fetchImpl });
      const runner = await connectSharing(f.state, bridge, sharing, { fetchImpl: f.fetchImpl, invoke });
      const taskId = crypto.randomUUID();
      f.state.shared.pending = { batch: { id: taskId } };
      const context = { contextVersion: 2, execution: { mode: 'trusted', connectorId: runner.runtimeId }, conversation: { id: 'room-1' }, request: { taskId } };
      const output = await runner.invoke(runner.managedProfile({ model_provider: 'codex', model: 'default', sandbox_mode: 'workspace-write' }),
        [{ role: 'user', content: 'Shared prompt' }], 'room-1', new AbortController().signal, context);
      expect(invoke.mock.calls[0][3]).toMatchObject({ shared: true, sharedFolder: null, config: expect.objectContaining({ sandbox_mode: 'read-only' }) });
      expect(JSON.parse(output).replies[0]).toMatchObject({ files: [], text: expect.stringContaining('no file-write permission') });
      // Read-only agents do not send existing project images either.
      expect(JSON.parse(output).replies[0].text).toContain('"photo.jpg" was not attached: this turn has no file-write permission');
      expect(fs.existsSync(path.join(project, '.jetspace-shared-files'))).toBe(false);
    } finally { fs.rmSync(project, { recursive: true, force: true }); }
  });

  test('an existing project image reaches the room through the bundle', async () => {
    const f = fixture({ allowEdits: true });
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-shared-image-'));
    f.state.native.project = project;
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(466275 - 4)]);
    fs.mkdirSync(path.join(project, 'images'));
    fs.writeFileSync(path.join(project, 'images', '101751.jpg'), jpeg);
    // The provider only names the image; it does not copy anything.
    const invoke = jest.fn(async () => JSON.stringify({ replies: [{ text: 'Here is 101751.jpg', audience: { mode: 'all' }, files: [{ path: 'images/101751.jpg' }] }] }));
    const uploads = [];
    const fetchImpl = async (url, options = {}) => {
      if (String(url).endsWith('/files') && options.method === 'POST') {
        uploads.push(Buffer.from(await options.body.get('file').arrayBuffer()));
        return new Response('{}', { status: 200 });
      }
      return f.fetchImpl(url, options);
    };
    try {
      const bridge = makeBridge(f.state, null, { fetchImpl });
      const runner = await connectSharing(f.state, bridge, sharing, { fetchImpl, invoke });
      const taskId = crypto.randomUUID();
      f.state.shared.pending = { batch: { id: taskId } };
      const context = { contextVersion: 2, execution: { mode: 'trusted', connectorId: runner.runtimeId }, conversation: { id: 'room-1' }, request: { taskId } };
      const profile = runner.managedProfile({ model_provider: 'codex', model: 'default', sandbox_mode: 'workspace-write' });
      const output = await runner.invoke(profile, [{ role: 'user', content: 'Send me the image' }], 'room-1', new AbortController().signal, context);
      // The bundle parses the checked reply as it would before saving it.
      const [reply] = runner.parseOutput(output, { messages: [{ id: crypto.randomUUID() }], context: { contextVersion: 2 } });
      expect(reply).toMatchObject({ text: 'Here is 101751.jpg', audience: { mode: 'all' } });
      expect(reply.files).toHaveLength(1);
      expect(reply.files[0]).toMatchObject({ name: '101751.jpg', type: 'image/jpeg' });
      expect(path.dirname(path.dirname(reply.files[0].path))).toBe(path.join(project, '.jetspace-shared-files'));
      const key = await crypto.webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const uploaded = await runner.upload('room-1', 1, key, reply.files[0], profile);
      expect(uploaded).toMatchObject({ name: '101751.jpg', type: 'image/jpeg' });
      const plain = await crypto.webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: uploads[0].subarray(0, 12), additionalData: Buffer.from('room-1:1') }, key, uploads[0].subarray(12));
      expect(Buffer.from(plain).equals(jpeg)).toBe(true);
    } finally { fs.rmSync(project, { recursive: true, force: true }); }
  });

  test('retry and skip release the server private-execution slot first', async () => {
    const f = fixture();
    f.state.shared = { runtimeId: crypto.randomUUID(), privateExecution: crypto.randomUUID() };
    const executionId = f.state.shared.privateExecution;
    expect(await releasePrivateExecution(f.state, f.fetchImpl)).toBe(true);
    const call = f.calls.find(item => item.route === '/api/agent/shared/release');
    expect(call.body).toEqual({ executionId });
    expect(call.headers['x-shared-runtime']).toBe(f.state.shared.runtimeId);
    expect(f.state.shared.privateExecution).toBeNull();
    expect(await releasePrivateExecution(f.state, f.fetchImpl)).toBe(false);
    const failing = { ...f.state, shared: { runtimeId: 'r', privateExecution: 'p' } };
    await expect(releasePrivateExecution(failing, async () => new Response('{}', { status: 503 }))).rejects.toThrow('No local state was changed');
    expect(failing.shared.privateExecution).toBe('p');
  });
});

describe('native run loop', () => {
  test('connects sharing at start and still stops cleanly on an undecryptable private message', async () => {
    const { run } = require('../../scripts/windows-agent-runner');
    const { saveState, loadState } = require('../../scripts/external-agent-bridge');
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-sharing-run-'));
    const file = path.join(work, 'state.json');
    const key = crypto.randomBytes(32).toString('base64');
    saveState(file, { version: 1, baseUrl: 'https://example.test', agentName: 'Windows', agentId: 'identity', token: 'agt_fixture', key, history: {}, pending: null,
      native: { project: work, directory: work, providers: ['codex'], allowEdits: false, current: { model_provider: 'codex', model: 'default', sandbox_mode: 'read-only' } } });
    const message = { messageId: 'waiting-message', responseType: 'text', encrypted: true, content: 'not:valid:ciphertext', attachments: [] };
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
      const route = String(url).replace('https://example.test', '');
      calls.push({ route, method: options.method || 'GET', body: options.body && JSON.parse(options.body) });
      const data = route === '/api/agent/shared/claim' ? null
        : route === '/api/agent/sharing-status' ? { enabled: true }
        : route === '/api/agent/shared/identity' && (options.method || 'GET') === 'GET' ? { agentId: 'identity', identity: null }
          : route.startsWith('/api/agent/config?') ? { agentId: 'identity', config: {} }
            : route.startsWith('/api/agent/responses?') ? { responses: [message] }
              : route === '/api/agent/shared/acquire' ? { config: {} } : {};
      return { ok: true, status: 200, headers: new Headers(), json: async () => data };
    };
    const invoke = jest.fn();
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(run(file, { fetchImpl, invoke, sharing })).rejects.toMatchObject({ code: 'MESSAGE_DECRYPTION_FAILED' });
      expect(log.mock.calls.flat().join('\n')).toContain('Sharing connected');
    } finally { log.mockRestore(); error.mockRestore(); }
    expect(calls.find(call => call.route === '/api/agent/shared/runtime').body).toMatchObject({ executionMode: 'trusted', protocol: 2 });
    expect(invoke).not.toHaveBeenCalled();
    expect(calls.some(call => call.route.endsWith('/responses/ack'))).toBe(false);
    expect(loadState(file).native.lastError).toContain('repair-encryption');
    // The private slot taken for the undecryptable message is released.
    const acquired = calls.find(call => call.route === '/api/agent/shared/acquire');
    expect(calls.find(call => call.route === '/api/agent/shared/release').body).toEqual({ executionId: acquired.body.executionId });
    expect(loadState(file).shared.privateExecution).toBeNull();
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
    fs.rmSync(work, { recursive: true, force: true });
  });
});
