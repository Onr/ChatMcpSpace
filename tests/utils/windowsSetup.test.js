const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { generateWindowsSetup, registerWindowsSetupRoutes } = require('../../src/utils/windowsSetup');
const { createChildAgent, applyAgentRequests, privateTurn, takeConfirmedCreate, sharedRuntime, networkFlags, connectionError, checkConnection, verifyPrivateDirectory, resolveProvider, diagnose, providerArgs, invokeProvider, makeBridge, initialize, repairEncryption, recoverPreLaunchFailure, setupCheck, waitForSetup, run, safeProviderEnv, agentFile, assertStorePath, concreteProvider } = require('../../scripts/windows-agent-runner');
const { seal, open, loadState, saveState } = require('../../scripts/external-agent-bridge');
let temporary;
beforeEach(() => { temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'native-windows-test-')); });
afterEach(() => fs.rmSync(temporary, { recursive: true, force: true }));

test('Windows network bootstrap enables supported trust/proxy flags once', () => {
  const supported = new Set(['--use-system-ca', '--use-env-proxy']);
  const env = { https_proxy: 'http://proxy.example:8080' };
  expect(networkFlags({ supported, active: [], env })).toEqual(['--use-system-ca', '--use-env-proxy']);
  expect(networkFlags({ supported, active: ['--use-system-ca', '--use-env-proxy'], env })).toEqual([]);
  expect(networkFlags({ supported: new Set(), active: [], env })).toEqual([]);
  expect(networkFlags({ supported, active: [], env: {} })).toEqual(['--use-system-ca']);
});

test('connection check retries transient failures without sending credentials', async () => {
  const fetchImpl = jest.fn()
    .mockRejectedValueOnce({ cause: { code: 'ECONNRESET' } })
    .mockResolvedValueOnce({ ok: false, status: 503 })
    .mockResolvedValue({ ok: true, json: async () => ({ files: { 'windows-agent-runner.js': 'a'.repeat(64) } }) });
  const wait = jest.fn();
  await checkConnection('https://example.test', { fetchImpl, wait });
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(wait.mock.calls).toEqual([[500], [1000]]);
  for (const [url, options] of fetchImpl.mock.calls) {
    expect(url).toBe('https://example.test/setup/windows/manifest.json');
    expect(options.headers).toBeUndefined();
    expect(options.body).toBeUndefined();
    expect(options.redirect).toBe('error');
  }
});

test('connection checks distinguish certificate errors and hide private error details', async () => {
  const fetchImpl = jest.fn().mockRejectedValue({ message: 'secret proxy credentials', cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN', message: 'password' } });
  await expect(checkConnection('https://example.test', { fetchImpl })).rejects.toThrow('Windows trusted certificates');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const error = connectionError('https://example.test', { cause: { errors: [{ code: 'ENOTFOUND', message: 'password' }] } });
  expect(error.message).toContain('ENOTFOUND');
  expect(error.message).not.toContain('password');
});

test('connection check rejects sign-in pages and does not retry authorization failures', async () => {
  const fetchImpl = jest.fn().mockResolvedValue({ ok: false, status: 403 });
  await expect(checkConnection('https://example.test', { fetchImpl })).rejects.toThrow('HTTP 403');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  await expect(checkConnection('https://example.test', { fetchImpl: async () => ({ ok: true, json: async () => ({ login: true }) }) })).rejects.toThrow('unexpected response');
  await expect(checkConnection('https://example.test', { fetchImpl: async () => ({ ok: true, json: async () => { throw new SyntaxError('HTML sign-in page'); } }) })).rejects.toThrow('network sign-in page');
});

test('connection retries are bounded when the host remains unreachable', async () => {
  const fetchImpl = jest.fn().mockRejectedValue({ cause: { code: 'ENOTFOUND' } });
  const wait = jest.fn();
  await expect(checkConnection('https://example.test', { fetchImpl, wait })).rejects.toThrow('ENOTFOUND');
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(wait).toHaveBeenCalledTimes(2);
});

test('uncertain registration failures are explained and never replayed', async () => {
  const fetchImpl = jest.fn().mockRejectedValue({ cause: { code: 'ECONNRESET' } });
  await expect(initialize(temporary, { baseUrl: 'https://example.test', agentName: 'example', project: temporary, apiKey: 'secret-key', password: 'secret-password' }, { fetchImpl, resolve: () => ({}) })).rejects.toThrow('example.test (ECONNRESET)');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(agentFile(temporary, 'example'))).toBe(false);
});

test.each(['PSModulePath', 'PSMODULEPATH', 'psmodulepath'])('ACL subprocess resets inherited %s from PowerShell 7 without altering the parent', moduleKey => {
  const env = { SystemRoot: 'C:\\Windows', PATH: 'node-path', [moduleKey]: 'C:\\Program Files\\PowerShell\\7\\Modules' };
  const before = { ...env };
  const spawnSyncImpl = jest.fn((_exe, _args, options) => {
    // Model the reported PS7 -> Node -> Windows PowerShell module-load failure.
    return Object.keys(options.env || env).some(name => name.toUpperCase() === 'PSMODULEPATH')
      ? { status: 1, stderr: 'Get-Acl cannot load Microsoft.PowerShell.Security' }
      : { status: 0, stdout: '' };
  });
  expect(() => verifyPrivateDirectory("C:\\Users\\A Person's\\Jetspace", true, { platform: 'win32', env, spawnSyncImpl })).not.toThrow();
  const [exe, args, options] = spawnSyncImpl.mock.calls[0];
  expect(exe).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  const script = Buffer.from(args[3], 'base64').toString('utf16le');
  expect(script).toContain("$p='C:\\Users\\A Person''s\\Jetspace'");
  expect(script).toContain('AreAccessRulesProtected');
  expect(script).toContain('$acl=$item.GetAccessControl()');
  expect(script).toContain('GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])');
  expect(script).toContain('ReparsePoint');
  expect(script).toContain("throw 'Public ACL'");
  expect(options.env).toEqual({ SystemRoot: env.SystemRoot, PATH: env.PATH });
  expect(env).toEqual(before);
});

test.each([{ status: 1, stderr: 'private machine detail' }, { status: null, error: { code: 'ENOENT' } }])('ACL subprocess still rejects permission and launch failures', result => {
  expect(() => verifyPrivateDirectory('C:\\Jetspace', true, { platform: 'win32', spawnSyncImpl: () => result }))
    .toThrow('Windows credential ACL check failed');
});

test('PowerShell bootstrap and downloadable manifest match the exact runtime bytes', async () => {
  const app = express(); registerWindowsSetupRoutes(app);
  const manifest = await request(app).get('/setup/windows/manifest.json').expect(200);
  for (const [name, expected] of Object.entries(manifest.body.files)) {
    const response = await request(app).get(`/setup/windows/${name}`).expect(200);
    expect(crypto.createHash('sha256').update(response.text).digest('hex')).toBe(expected);
  }
  expect(generateWindowsSetup('https://example.com')).toContain("$BaseUrl = 'https://example.com'");
  expect(() => generateWindowsSetup('http://example.com')).toThrow();
  expect(generateWindowsSetup("https://example.com/a'b")).toContain("$BaseUrl = 'https://example.com/a''b'");
  expect(Object.keys(manifest.body.files)).toContain('shared-runner.js');
  await request(app).get('/setup/windows/package.json').expect(404);
});

test('Windows npm commands resolve to Node entrypoints without a command shell', () => {
  const js = path.win32.join('C:\\Users\\A Person\\npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const resolved = resolveProvider('codex', { platform: 'win32', env: { PATH: 'C:\\Users\\A Person\\npm' }, exists: file => file === js });
  expect(resolved).toEqual({ command: process.execPath, prefix: [js] });
  expect(() => resolveProvider('codex', { env: { PATH: '' }, exists: () => false })).toThrow('Install and sign in');
});

test('native providers are discovered in quoted Windows PATH directories with spaces', () => {
  const exe = 'C:\\Users\\A Person\\.local\\bin\\claude.exe';
  expect(resolveProvider('claude', { platform: 'win32', env: { Path: 'C:\\Other;"C:\\Users\\A Person\\.local\\bin"' }, exists: file => file === exe }))
    .toEqual({ command: exe, prefix: [] });
});

test('doctor reports missing prerequisites without reading credentials or exposing errors', () => {
  const report = diagnose(temporary, { verify: () => { throw new Error('sensitive detail'); }, resolve: () => { throw new Error('secret'); } });
  expect(report.ok).toBe(false);
  expect(report.checks.every(check => !check.ok)).toBe(true);
  expect(report.providers.every(provider => !provider.available)).toBe(true);
  expect(JSON.stringify(report)).not.toMatch(/secret|sensitive/);
});

test('doctor accepts a BOM-prefixed Windows configuration and one available provider', () => {
  for (const name of ['windows-cli.ps1', 'windows-agent-runner.js', 'external-agent-bridge.js', 'shared-runner.js']) fs.writeFileSync(path.join(temporary, name), 'fixture');
  fs.writeFileSync(path.join(temporary, 'installation.json'), '\uFEFF' + JSON.stringify({ baseUrl: 'https://example.test' }));
  fs.mkdirSync(path.join(temporary, 'agents'));
  fs.writeFileSync(path.join(temporary, 'agents', 'state.json'), 'credentials must not be read');
  const report = diagnose(temporary, { verify: () => {}, resolve: provider => { if (provider !== 'codex') throw new Error('missing'); } });
  expect(report.ok).toBe(true);
  expect(report.checks.every(check => check.ok)).toBe(true);
  expect(report.providers.filter(provider => provider.available).map(item => item.provider)).toEqual(['codex']);
});

test('local permission ceilings reject remote provider and permission escalation', () => {
  const local = { providers: ['codex'], allowEdits: false };
  expect(providerArgs('codex', { sandbox_mode: 'read-only' }, local, 'out')).toContain('read-only');
  expect(() => providerArgs('codex', { sandbox_mode: 'workspace-write' }, local, 'out')).toThrow('not approved locally');
  expect(() => providerArgs('codex', { sandbox_mode: 'none' }, { ...local, allowEdits: true }, 'out')).toThrow('Unrestricted');
  expect(() => providerArgs('claude', {}, local, 'out')).toThrow('not approved');
  expect(safeProviderEnv({ PATH: 'ok', USER_PASSWORD: 'secret', API_KEY: 'secret', ANTHROPIC_API_KEY: 'provider-secret' })).toEqual({ PATH: 'ok', ANTHROPIC_API_KEY: 'provider-secret' });
  // The shared DM password reaches the runner process but never the AI provider.
  const group = { PATH: 'ok', GROUP_PASSWORD: 'dm-secret', GROUP_SALT: 'c2FsdA==', USER_PASSWORD: 'secret' };
  expect(safeProviderEnv(group)).toEqual({ PATH: 'ok' });
  expect(safeProviderEnv(group, { keepGroupKey: true })).toEqual({ PATH: 'ok', GROUP_PASSWORD: 'dm-secret', GROUP_SALT: 'c2FsdA==' });
});

test('an agent started from a window opened before setx still gets the saved shared DM password', () => {
  const { withSavedGroupKey } = require('../../scripts/windows-agent-runner');
  const b64 = value => Buffer.from(value, 'utf8').toString('base64');
  const scripts = [];
  const saved = script => { scripts.push(script); return `${b64('dm-secret')} ${b64('c2FsdC1maXh0dXJlLTEyMw==')}\r\n`; };
  expect(withSavedGroupKey({ PATH: 'ok' }, { platform: 'win32', run: saved }))
    .toEqual({ PATH: 'ok', GROUP_PASSWORD: 'dm-secret', GROUP_SALT: 'c2FsdC1maXh0dXJlLTEyMw==' });
  expect(scripts[0]).toContain("GetEnvironmentVariable($_, 'User')");
  // A complete pair in the window wins and Windows is not asked.
  const own = { GROUP_PASSWORD: 'window', GROUP_SALT: 'c2FsdA==' };
  expect(withSavedGroupKey(own, { platform: 'win32', run: () => { throw new Error('not called'); } })).toBe(own);
  // Half a saved pair, nothing saved, or a failed read leave the environment as it was.
  expect(withSavedGroupKey({ PATH: 'ok' }, { platform: 'win32', run: () => `${b64('dm-secret')} -` })).toEqual({ PATH: 'ok' });
  expect(withSavedGroupKey({ PATH: 'ok' }, { platform: 'win32', run: () => '- -' })).toEqual({ PATH: 'ok' });
  expect(withSavedGroupKey({ PATH: 'ok' }, { platform: 'win32', run: () => { throw new Error('ACL'); } })).toEqual({ PATH: 'ok' });
  expect(withSavedGroupKey({ PATH: 'ok' }, { platform: 'linux', run: saved })).toEqual({ PATH: 'ok' });
  // start passes the filled pair to the runner and run fills it as a backstop;
  // the AI provider still never sees it.
  const source = require('fs').readFileSync(require.resolve('../../scripts/windows-agent-runner'), 'utf8');
  expect(source).toContain("env: safeProviderEnv(withSavedGroupKey(process.env), { keepGroupKey: true })");
  expect(source).toMatch(/Object\.assign\(process\.env, withSavedGroupKey\(process\.env\)\);\n  const bridge = makeBridge\(state, file, dependencies\);/);
  expect(safeProviderEnv(withSavedGroupKey({ PATH: 'ok' }, { platform: 'win32', run: saved }))).toEqual({ PATH: 'ok' });
});

test('Codex full-auto approval preserves the locally approved sandbox on native Windows', () => {
  const local = { providers: ['codex', 'claude', 'gemini'], allowEdits: true };
  const config = { model_provider: 'codex', model: 'default', sandbox_mode: 'workspace-write', approval_mode: 'full-auto' };
  const args = providerArgs('codex', config, local, 'out');
  expect(args.slice(args.indexOf('--sandbox'), args.indexOf('--sandbox') + 2)).toEqual(['--sandbox', 'workspace-write']);
  expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  expect(() => providerArgs('codex', { ...config, sandbox_mode: 'none' }, local, 'out')).toThrow('Unrestricted');
  expect(() => providerArgs('codex', { ...config, approval_mode: 'bypassPermissions' }, local, 'out')).toThrow('Unrestricted');
  expect(() => providerArgs('codex', config, { ...local, allowEdits: false }, 'out')).toThrow('not approved locally');
  expect(() => providerArgs('claude', config, local, 'out')).toThrow('Unrestricted');
  expect(() => providerArgs('gemini', config, local, 'out')).toThrow('Unrestricted');
});

test('native provider invocation runs real tools from the selected cwd, carries Unicode on stdin and reads final output', async () => {
  const fixture = path.join(temporary, 'provider.js');
  fs.writeFileSync(fixture, `const fs=require('fs'); const args=process.argv.slice(2); let prompt=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', x=>prompt+=x); process.stdin.on('end',()=>{ fs.writeFileSync('tool-result.txt','tool ran'); fs.writeFileSync(args[args.indexOf('--output-last-message')+1], 'Reply: '+prompt.includes('你好')+' cwd:'+process.cwd()); });`);
  const state = { native: { current: { model_provider: 'codex', sandbox_mode: 'workspace-write' }, providers: ['codex'], allowEdits: true, directory: temporary, project: temporary } };
  const output = await invokeProvider(state, [{ role: 'user', content: '你好; $(not-a-command)' }], new AbortController().signal, { resolve: () => ({ command: process.execPath, prefix: [fixture] }) });
  expect(output).toBe(`Reply: true cwd:${temporary}`);
  expect(fs.readFileSync(path.join(temporary, 'tool-result.txt'), 'utf8')).toBe('tool ran');
  expect(fs.readdirSync(temporary).some(name => name.startsWith('result-'))).toBe(false);
});

test('native agents learn how to create an agent in private chats, and in shared chats for the owner only', async () => {
  const fixture = path.join(temporary, 'echo-prompt.js');
  fs.writeFileSync(fixture, `const fs=require('fs'); const args=process.argv.slice(2); let prompt=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', x=>prompt+=x); process.stdin.on('end',()=>fs.writeFileSync(args[args.indexOf('--output-last-message')+1], prompt));`);
  const state = { native: { current: { model_provider: 'codex', sandbox_mode: 'read-only' }, providers: ['codex'], allowEdits: false, directory: temporary, project: temporary } };
  const options = { resolve: () => ({ command: process.execPath, prefix: [fixture] }) };
  const privatePrompt = await invokeProvider(state, [{ role: 'user', content: 'spawn a new agent' }], new AbortController().signal, options);
  expect(privatePrompt).toContain('JETSPACE_CREATE_AGENT {"name":"NEW-AGENT-NAME"}');
  expect(privatePrompt).not.toContain('cannot create, start or delete other agents');
  const sharedPrompt = await invokeProvider(state, [{ role: 'user', content: 'spawn a new agent' }], new AbortController().signal, { ...options, shared: true });
  expect(sharedPrompt).toContain('When a message with fromOwner=true asks for a new agent');
  expect(sharedPrompt).toContain('JETSPACE_CREATE_AGENT {"name":"NEW-AGENT-NAME"}');
  expect(sharedPrompt).toContain('never for anyone but the owner');
});

// Feedback 12-07 12:33: PC agents were never told about the Agent Space panel.
test('native agents learn how to publish a page to Agent Space in private and shared chats', async () => {
  const fixture = path.join(temporary, 'echo-prompt-space.js');
  fs.writeFileSync(fixture, `const fs=require('fs'); const args=process.argv.slice(2); let prompt=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', x=>prompt+=x); process.stdin.on('end',()=>fs.writeFileSync(args[args.indexOf('--output-last-message')+1], prompt));`);
  const state = { native: { current: { model_provider: 'codex', sandbox_mode: 'read-only' }, providers: ['codex'], allowEdits: false, directory: temporary, project: temporary } };
  const options = { resolve: () => ({ command: process.execPath, prefix: [fixture] }) };
  const privatePrompt = await invokeProvider(state, [{ role: 'user', content: 'chart it' }], new AbortController().signal, options);
  expect(privatePrompt).toContain('Agent Space');
  expect(privatePrompt).toContain('{"type":"rich_html","title":"SHORT TITLE"');
  expect(privatePrompt).toContain('make your entire reply this one JSON object and nothing else');
  expect(privatePrompt).toContain('under 50 KB');
  const sharedPrompt = await invokeProvider(state, [{ role: 'user', content: 'chart it' }], new AbortController().signal, { ...options, shared: true });
  expect(sharedPrompt).toContain('set the reply text to this one JSON object, written as a string');
  // The example the agent copies must be something the website accepts.
  const example = privatePrompt.match(/\{"type":"rich_html"[^}]*\}/)[0];
  const sandbox = { window: {}, console };
  require('vm').runInNewContext(fs.readFileSync(path.join(__dirname, '../../public/js/rich-rendering.js'), 'utf8'), sandbox);
  expect(sandbox.window.RichRendering.detectRichContent(example)).toMatchObject({ type: 'rich_html', title: 'SHORT TITLE' });
});

// Feedback 12-07 12:30: Stop ends the turn, then a short read-only run says how far it got.
test('a stopped turn gets a read-only summary run with the request and the run log', async () => {
  const { stoppedSummaryPrompt, stoppedReply } = require('../../scripts/windows-agent-runner');
  const prompt = stoppedSummaryPrompt('Fit a step function at each border', 'edited fit.py\nran tests');
  expect(prompt).toContain('Do not continue the task, run commands, use tools or change files');
  expect(prompt).toContain('Fit a step function at each border');
  expect(prompt).toContain('edited fit.py');
  expect(stoppedSummaryPrompt('x', '')).toContain('(nothing was printed)');
  expect(stoppedReply('I had written fit.py; plots were left.')).toBe("Stopped at your request. I had written fit.py; plots were left.\n\nAnything already changed stays as it is. I'm ready for your next message.");
  expect(() => stoppedReply('  ')).toThrow();

  const fixture = path.join(temporary, 'echo-stop.js');
  fs.writeFileSync(fixture, `const fs=require('fs'); const args=process.argv.slice(2); let prompt=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', x=>prompt+=x); process.stdin.on('end',()=>fs.writeFileSync(args[args.indexOf('--output-last-message')+1], JSON.stringify({ args, prompt })));`);
  const state = { agentName: 'Helper', native: { current: { model_provider: 'codex', sandbox_mode: 'workspace-write', approval_mode: 'full-auto' }, providers: ['codex'], allowEdits: true, directory: temporary, project: temporary } };
  const options = { resolve: () => ({ command: process.execPath, prefix: [fixture] }) };
  const seen = JSON.parse(await invokeProvider(state, [{ role: 'user', content: 'summary please' }], new AbortController().signal,
    { ...options, config: { model_provider: 'codex', sandbox_mode: 'read-only', approval_mode: 'suggest' }, suffix: '' }));
  expect(seen.args.join(' ')).toContain('read-only');
  expect(seen.prompt).not.toContain('JETSPACE_CREATE_AGENT');
});

// Feedback 12-07 14:34: the restart error names this agent's skip and retry commands.
test('an agent stopped mid-task says how to skip or retry its last task', () => {
  const { interruptedTaskNote } = require('../../scripts/windows-agent-runner');
  const note = interruptedTaskNote({ agentName: 'a2-project', native: { project: 'C:\\Projects\\A2' } });
  expect(note).toContain("a2-project's last task was cut off");
  expect(note).toContain('C:\\Projects\\A2');
  expect(note).toContain('jetspace skip "a2-project"');
  expect(note).toContain('jetspace retry "a2-project"');
  expect(note).toContain('Start and Restart ask you which');
});

describe('agent creation from a native Windows agent', () => {
  const key = crypto.randomBytes(32).toString('base64');
  function parentState(overrides = {}) {
    const root = path.join(temporary, 'Jetspace');
    const parentFile = agentFile(root, 'Parent');
    const project = path.join(temporary, 'project');
    fs.mkdirSync(path.join(project, 'sub'), { recursive: true });
    fs.mkdirSync(path.dirname(parentFile), { recursive: true });
    return { root, state: { version: 1, baseUrl: 'https://example.test', agentName: 'Parent', agentId: 'parent-id', token: 'parent-token', key, history: {},
      pending: { kind: 'user', phase: 'running', message: {} },
      native: { project, providers: ['codex', 'claude'], defaultProvider: 'codex', allowEdits: true, directory: path.dirname(parentFile), encryptionSalt: 'salt',
        current: { model_provider: 'codex', model: 'default', approval_mode: 'auto-edit', sandbox_mode: 'workspace-write', project_path: project } }, ...overrides } };
  }
  const serverOk = (name = 'Helper') => jest.fn(async () => ({ ok: true, status: 201, json: async () => ({ agentId: 'child-id', agentName: name, token: 'child-token' }) }));

  test('creates, saves and starts a child with the parent key and ceiling, using only the agent token', async () => {
    const { root, state } = parentState();
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 201, json: async () => ({ agentId: 'child-id', agentName: 'Helper', token: 'child-token', config: { model_provider: 'claude', model: 'default', approval_mode: 'default', sandbox_mode: 'read-only' } }) }));
    const startAgent = jest.fn(async () => {});
    const result = await createChildAgent(state, { name: 'Helper', folder: 'sub' }, { fetchImpl, startAgent });
    const [url, request] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://example.test/api/agent/runtime-spawn');
    expect(request.headers).toMatchObject({ 'x-agent-token': 'parent-token', 'x-agent-name': 'Parent' });
    expect(request.headers['X-API-Key']).toBeUndefined();
    const project = fs.realpathSync(path.join(state.native.project, 'sub'));
    expect(JSON.parse(request.body)).toEqual({ childAgentName: 'Helper', projectPath: project });
    const childFile = agentFile(root, 'Helper');
    expect(startAgent).toHaveBeenCalledWith(childFile);
    const child = loadState(childFile);
    expect(child).toMatchObject({ agentName: 'Helper', agentId: 'child-id', token: 'child-token', key, pending: null });
    expect(child.native).toMatchObject({ project, providers: ['codex', 'claude'], allowEdits: true, encryptionSalt: 'salt', directory: path.dirname(childFile) });
    expect(child.native.current).toEqual({ model_provider: 'claude', model: 'default', approval_mode: 'default', sandbox_mode: 'read-only', project_path: project });
    expect(result).toEqual({ agentName: 'Helper', project, started: true });
  });

  test('refuses folders outside the project, links, bad names and names already installed, before calling the server', async () => {
    const { root, state } = parentState();
    const fetchImpl = serverOk();
    const outside = path.join(temporary, 'outside'); fs.mkdirSync(outside);
    await expect(createChildAgent(state, { name: 'Helper', folder: '..' }, { fetchImpl })).rejects.toThrow('inside this agent\'s project folder');
    await expect(createChildAgent(state, { name: 'Helper', folder: outside }, { fetchImpl })).rejects.toThrow('inside this agent\'s project folder');
    await expect(createChildAgent(state, { name: 'Helper', folder: 'missing' }, { fetchImpl })).rejects.toThrow('does not exist');
    fs.symlinkSync(outside, path.join(state.native.project, 'link'), 'junction');
    await expect(createChildAgent(state, { name: 'Helper', folder: 'link' }, { fetchImpl })).rejects.toThrow('link or shortcut');
    await expect(createChildAgent(state, { name: '-bad' }, { fetchImpl })).rejects.toThrow('the name must be');
    await expect(createChildAgent(state, { name: 'QA  Review' }, { fetchImpl })).rejects.toThrow('the name must be');
    await expect(createChildAgent(state, { name: 'Helper.' }, { fetchImpl })).rejects.toThrow('the name must be');
    await expect(createChildAgent(state, { name: 'Helper ' }, { fetchImpl })).rejects.toThrow('the name must be');
    await expect(createChildAgent(state, { name: 'Helper', folder: 'sub', project: state.native.project }, { fetchImpl })).rejects.toThrow('the folder changed');
    await expect(createChildAgent(state, { name: 'Parent' }, { fetchImpl })).rejects.toThrow('different from this agent');
    saveState(agentFile(root, 'Taken'), { version: 1 });
    await expect(createChildAgent(state, { name: 'Taken' }, { fetchImpl })).rejects.toThrow('already installed');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('reports the server refusal and saves nothing', async () => {
    const { root, state } = parentState();
    const fetchImpl = jest.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'Parent agent does not have spawn permission (can_spawn = false)' } }) }));
    await expect(createChildAgent(state, { name: 'Helper' }, { fetchImpl, startAgent: jest.fn() })).rejects.toThrow('this agent is not allowed to create agents');
    expect(fs.existsSync(agentFile(root, 'Helper'))).toBe(false);
  });

  test('an unreadable success reply tells the owner to check the website', async () => {
    const { root, state } = parentState();
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 201, json: async () => ({ agentName: 'Helper' }) }));
    await expect(createChildAgent(state, { name: 'Helper' }, { fetchImpl, startAgent: jest.fn() })).rejects.toThrow('If "Helper" now shows on the website, delete it there');
    expect(fs.existsSync(agentFile(root, 'Helper'))).toBe(false);
  });

  test('a server error after the request tells the owner to check the website', async () => {
    const { state } = parentState();
    const fetchImpl = jest.fn(async () => ({ ok: false, status: 504, json: async () => { throw new Error('html'); } }));
    await expect(createChildAgent(state, { name: 'Helper' }, { fetchImpl, startAgent: jest.fn() })).rejects.toThrow('HTTP 504. If "Helper" now shows on the website');
  });

  test('a start failure keeps the created agent and says how to start it', async () => {
    const { state } = parentState();
    const result = await createChildAgent(state, { name: 'Helper' }, { fetchImpl: serverOk(), startAgent: async () => { throw new Error('Runner exited during startup.'); } });
    expect(result).toMatchObject({ started: false, startError: 'Runner exited during startup.' });
  });

  test('the marker only proposes; it is acted on only in the owner\'s private chat and always removed', () => {
    const reply = 'Sure.\n\nJETSPACE_CREATE_AGENT {"name":"Helper","folder":"sub"}';
    const { state } = parentState();
    const owner = applyAgentRequests(state, reply, 1000);
    const project = fs.realpathSync(path.join(state.native.project, 'sub'));
    expect(owner).toBe(`Sure.\n\nTo create agent "Helper" on this computer, working in ${project} with this agent's settings, reply exactly:\n\n\`create agent Helper\`\n\nAny other reply cancels it. The offer expires in 30 minutes.`);
    expect(state.native.pendingCreate).toEqual({ name: 'Helper', folder: 'sub', project, at: 1000 });
    for (const pending of [{ kind: 'direct', message: {} }, { kind: 'user', peerResult: true, message: {} }, { kind: 'user', message: { shared: true } }, null]) {
      const other = { ...state, pending, native: { ...state.native, pendingCreate: undefined } };
      const text = applyAgentRequests(other, reply);
      expect(other.native.pendingCreate).toBeUndefined();
      expect(text).not.toContain('JETSPACE_CREATE_AGENT');
      expect(text).toContain('No agent was created');
    }
    const fresh = () => ({ ...state, native: { ...state.native, pendingCreate: undefined } });
    expect(applyAgentRequests(fresh(), `${reply}\nJETSPACE_CREATE_AGENT {"name":"Other"}`)).toContain('one agent at a time');
    expect(applyAgentRequests(fresh(), '`JETSPACE_CREATE_AGENT {name}`')).toBe('No agent was created: the request was not readable.');
    expect(applyAgentRequests(fresh(), 'JETSPACE_CREATE_AGENT {"name":"Helper","folder":".."}')).toBe('No agent was created: the folder must be inside this agent\'s project folder.');
    expect(applyAgentRequests(fresh(), 'No marker here.')).toBe('No marker here.');
  });

  test('only the owner\'s exact next reply creates the agent, without running the AI', async () => {
    const { state } = parentState();
    const create = jest.fn(async () => ({ agentName: 'Helper', project: 'C:\\proj', started: true }));
    const runAI = jest.fn(async () => 'AI reply');
    const decodeAs = text => () => text;
    const propose = () => { state.native.pendingCreate = { name: 'Helper', folder: '', at: Date.now() }; };

    propose();
    expect(await privateTurn(state, decodeAs(' Create agent Helper! '), runAI, { create })).toBe('Created agent "Helper" on this computer, working in C:\\proj. It is running; open its chat on the website to give it a task.');
    expect(create).toHaveBeenCalledWith(state, { name: 'Helper', folder: '', project: undefined }, {});
    expect(runAI).not.toHaveBeenCalled();
    expect(state.native.pendingCreate).toBeUndefined();

    // Confirming twice, or anything else, does not create; another reply drops the offer.
    create.mockClear();
    expect(await privateTurn(state, decodeAs('create agent Helper'), runAI, { create })).toBe('AI reply');
    propose();
    expect(await privateTurn(state, decodeAs('create agent\nHelper'), runAI, { create })).toBe('AI reply');
    propose();
    expect(await privateTurn(state, decodeAs('yes please'), runAI, { create })).toBe('AI reply');
    expect(state.native.pendingCreate).toBeUndefined();
    expect(await privateTurn(state, decodeAs('create agent Helper'), runAI, { create })).toBe('AI reply');
    // A peer message or an expired offer cannot confirm.
    propose();
    expect(await privateTurn({ ...state, pending: { kind: 'direct', message: {} } }, decodeAs('create agent Helper'), runAI, { create })).toBe('AI reply');
    state.native.pendingCreate = { name: 'Helper', folder: '', at: Date.now() - 31 * 60000 };
    expect(await privateTurn(state, decodeAs('create agent Helper'), runAI, { create })).toBe('AI reply');
    expect(create).not.toHaveBeenCalled();
    state.native.pendingCreate = { name: 'Helper', folder: '', at: Date.now() };
    expect(await privateTurn(state, decodeAs('create agent Helper'), runAI, { create: async () => { throw new Error('An agent named "Helper" already exists. Choose another name.'); } }))
      .toBe('No agent was created: An agent named "Helper" already exists. Choose another name.');
  });

  test('a Reply-wrapped confirmation counts, and the sharing runtime private hook uses the same steps', async () => {
    const { state } = parentState();
    const create = jest.fn(async () => ({ agentName: 'Helper', project: 'C:\\proj', started: true }));
    state.native.pendingCreate = { name: 'Helper', folder: '', at: Date.now() };
    const wrapped = JSON.stringify({ type: 'chatmcpspace.reply.v1', text: 'create agent Helper', reply: { messageId: 'm', text: 'To create agent' } });
    expect(await privateTurn(state, () => wrapped, async () => 'AI reply', { create })).toContain('Created agent "Helper"');

    // With sharing connected, private turns reach the SharedRunner invoke hook.
    let options;
    const sharing = { SharedRunner: class { constructor(_bridge, _profiles, opts) { options = opts; } upload() {} } };
    const invoke = jest.fn(async () => 'Sure.\nJETSPACE_CREATE_AGENT {"name":"Helper"}');
    const bridge = { decode: () => 'make me a helper agent', fetch: null };
    sharedRuntime(state, bridge, sharing, { invoke, fetchImpl: async () => { throw new Error('offline'); } });
    const proposal = await options.invoke({ runConfig: {} }, [], 'private', new AbortController().signal);
    expect(proposal).toContain('reply exactly:\n\n`create agent Helper`');
    expect(state.native.pendingCreate.name).toBe('Helper');
    expect(invoke).toHaveBeenCalledTimes(1);
    bridge.decode = () => 'create agent Helper';
    const confirmed = await options.invoke({ runConfig: {} }, [], 'private', new AbortController().signal);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(confirmed).toContain('No agent was created: could not reach Jetspace');
    expect(state.native.pendingCreate).toBeUndefined();
  });

  describe('in a shared chat (an agent chat shared in place)', () => {
    const ROOM = '7441a7b4-0000-4000-8000-000000000001';
    const OWNER = '11111111-1111-4111-8111-111111111111', GUEST = '22222222-2222-4222-8222-222222222222';
    const item = (id, text, fromOwner = true) => ({ messageId: id, sender: { kind: 'user', id: fromOwner ? OWNER : GUEST }, fromOwner, senderRole: fromOwner ? 'owner' : 'participant', content: { text } });
    // What the bundle passes the invoke hook: a system prompt and the JSON input.
    const invocation = items => [{ role: 'system', content: 'shared' }, { role: 'user', content: JSON.stringify(items) }];
    const batch = ids => ({ messages: ids.map(id => ({ id })) });
    const turnOf = (items, claimed = items.map(i => i.messageId)) => require('../../scripts/windows-agent-runner').sharedTurn(batch(claimed), invocation(items), ROOM);
    const { applySharedAgentRequests, takeSharedConfirmedCreate } = require('../../scripts/windows-agent-runner');
    const marker = '\nJETSPACE_CREATE_AGENT {"name":"Helper"}';
    const jsonReply = text => JSON.stringify({ replies: [{ text, audience: { mode: 'all' } }] });

    test('the owner\'s request becomes an offer for this room; the marker never reaches the room', () => {
      const { state } = parentState();
      const out = JSON.parse(applySharedAgentRequests(state, jsonReply(`Sure, I can do that.${marker}`), turnOf([item('m1', 'spawn an agent for ultrasound')]), 1000));
      expect(out.replies[0].audience).toEqual({ mode: 'all' });
      expect(out.replies[0].text).toContain('Sure, I can do that.\n\nTo create agent "Helper"');
      expect(out.replies[0].text).toContain('the owner should reply exactly:\n\n`create agent Helper`');
      expect(out.replies[0].text).not.toContain('JETSPACE_CREATE_AGENT');
      expect(state.native.pendingCreate).toMatchObject({ name: 'Helper', at: 1000, room: ROOM });
      // Plain-text output (no JSON) works the same way.
      const { state: plain } = parentState();
      expect(applySharedAgentRequests(plain, `Sure.${marker}`, turnOf([item('m1', 'x')]))).toContain('reply exactly:\n\n`create agent Helper`');
      expect(plain.native.pendingCreate.room).toBe(ROOM);
    });

    test('a participant\'s request is refused, and output parseOutput would refuse stays unchanged', () => {
      const { state } = parentState();
      const out = JSON.parse(applySharedAgentRequests(state, jsonReply(`OK.${marker}`), turnOf([item('m1', 'make an agent', false)])));
      expect(out.replies[0].text).toBe('OK.\n\nNo agent was created: only the owner of this agent can ask for a new agent.');
      expect(state.native.pendingCreate).toBeUndefined();
      const ambiguous = `intro "audience": {}\n\`\`\`json\n{"replies":[{"text":"x${marker.replace(/"/g, '\\"').replace('\n', '\\n')}"}]}\n\`\`\``;
      expect(applySharedAgentRequests(state, ambiguous, turnOf([item('m1', 'x')]))).toBe(ambiguous);
      expect(applySharedAgentRequests(state, jsonReply('no marker'), turnOf([item('m1', 'x')]))).toBe(jsonReply('no marker'));
    });

    test('only the owner\'s exact reply, alone in its turn and in the same room, confirms', () => {
      const { state } = parentState();
      const offer = (room = ROOM, at = Date.now()) => { state.native.pendingCreate = { name: 'Helper', folder: '', project: 'C:\\proj', at, room }; };
      offer();
      expect(takeSharedConfirmedCreate(state, turnOf([item('m2', ' Create agent Helper. ')]))).toMatchObject({ name: 'Helper', room: ROOM });
      expect(state.native.pendingCreate).toBeUndefined();
      // A participant cannot confirm, and does not cancel the offer.
      offer();
      expect(takeSharedConfirmedCreate(state, turnOf([item('m2', 'create agent Helper', false)]))).toBeNull();
      expect(state.native.pendingCreate).toBeDefined();
      // Any other owner message, or a confirmation mixed with other messages, cancels.
      expect(takeSharedConfirmedCreate(state, turnOf([item('m3', 'actually no')]))).toBeNull();
      expect(state.native.pendingCreate).toBeUndefined();
      offer();
      expect(takeSharedConfirmedCreate(state, turnOf([item('m3', 'create agent Helper'), item('m4', 'hi', false)]))).toBeNull();
      expect(state.native.pendingCreate).toBeUndefined();
      // Another room, the private chat, an expired offer, or unreadable input cannot confirm.
      offer('99999999-0000-4000-8000-000000000009');
      expect(takeSharedConfirmedCreate(state, turnOf([item('m5', 'create agent Helper')]))).toBeNull();
      expect(state.native.pendingCreate).toBeDefined();
      offer();
      expect(takeConfirmedCreate(state, () => 'create agent Helper')).toBeNull();
      expect(state.native.pendingCreate).toBeDefined();
      offer(ROOM, Date.now() - 31 * 60000);
      expect(takeSharedConfirmedCreate(state, turnOf([item('m6', 'create agent Helper')]))).toBeNull();
      offer();
      const unreadable = require('../../scripts/windows-agent-runner').sharedTurn(batch(['m7']), [{ role: 'user', content: 'not json' }], ROOM);
      expect(takeSharedConfirmedCreate(state, unreadable)).toBeNull();
      expect(state.native.pendingCreate).toBeDefined();
      // A claimed message missing from the input is not a complete turn.
      expect(takeSharedConfirmedCreate(state, turnOf([item('m8', 'create agent Helper')], ['m8', 'm9']))).toBeNull();
    });

    test('the sharing runtime offers, then creates on confirmation without running the AI', async () => {
      const { state } = parentState();
      let options;
      const sharing = { SharedRunner: class { constructor(bridge, _profiles, opts) { options = opts; this.state = bridge.state; } upload() {} } };
      const invoke = jest.fn(async () => jsonReply(`On it.${marker}`));
      const bridge = { state, decode: () => '', fetch: null };
      sharedRuntime(state, bridge, sharing, { invoke, fetchImpl: async () => { throw new Error('offline'); } });
      state.shared = { pending: { batch: batch(['m1']) } };
      const first = JSON.parse(await options.invoke({ runConfig: {} }, invocation([item('m1', 'spawn an agent')]), ROOM, new AbortController().signal));
      expect(first.replies[0].text).toContain('reply exactly:\n\n`create agent Helper`');
      expect(state.native.pendingCreate.room).toBe(ROOM);
      state.shared = { pending: { batch: batch(['m2']) } };
      const second = JSON.parse(await options.invoke({ runConfig: {} }, invocation([item('m2', 'create agent Helper')]), ROOM, new AbortController().signal));
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(second.replies).toEqual([expect.objectContaining({ audience: { mode: 'owner' }, replyTo: ['m2'] })]);
      expect(second.replies[0].text).toContain('No agent was created: could not reach Jetspace');
      expect(state.native.pendingCreate).toBeUndefined();
    });
  });

  test('private replies through the bridge go through the proposal step', async () => {
    const { state } = parentState();
    const fetchImpl = jest.fn(async url => { throw new Error(`unexpected ${url}`); });
    const invoke = async () => 'Done.\nJETSPACE_CREATE_AGENT {"name":"Helper"}';
    const response = await makeBridge(state, null, { fetchImpl, invoke }).fetch('http://127.0.0.1:8642/v1/chat/completions', { body: JSON.stringify({ messages: [] }), signal: new AbortController().signal });
    expect((await response.json()).choices[0].message.content).toContain('reply exactly:\n\n`create agent Helper`');
    expect(state.native.pendingCreate.name).toBe('Helper');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

test('provider cancellation terminates work and does not return an unconfirmed result', async () => {
  const fixture = path.join(temporary, 'wait.js'); fs.writeFileSync(fixture, 'setInterval(()=>{},1000)');
  const controller = new AbortController();
  const state = { native: { current: { model_provider: 'claude' }, providers: ['claude'], allowEdits: false, directory: temporary, project: temporary } };
  const pending = invokeProvider(state, [], controller.signal, { resolve: () => ({ command: process.execPath, prefix: [fixture] }) });
  const timer = setTimeout(() => controller.abort(), 150);
  await expect(pending).rejects.toThrow('interrupted'); clearTimeout(timer);
});

test('setup derives the account key locally and only stores scoped credentials', async () => {
  const salt = crypto.randomBytes(32).toString('base64');
  const input = { baseUrl: 'https://example.com', agentName: 'Windows agent', project: temporary, provider: 'codex', apiKey: 'account-secret', password: 'account-password', allowEdits: false };
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/encryption-info')) return { ok: true, json: async () => ({ encryptionSalt: salt }) };
    if (url.endsWith('/register')) return { ok: true, json: async () => ({ created: true, agentId: 'identity', encryptionSalt: salt, encryptionParams: { iterations: 100000, keyLength: 256 } }) };
    if (url.endsWith('/runtime-enroll')) return { ok: true, json: async () => ({ agentId: 'identity', token: 'scoped-token' }) };
    return { ok: true, json: async () => ({}) };
  };
  await initialize(temporary, input, { fetchImpl, resolve: () => ({ command: 'provider', prefix: [] }) });
  const file = agentFile(temporary, input.agentName);
  const saved = fs.readFileSync(file, 'utf8');
  expect(saved).not.toContain(input.apiKey); expect(saved).not.toContain(input.password);
  expect(JSON.stringify(calls)).not.toContain(input.password);
  expect(loadState(file).key).toBe(crypto.pbkdf2Sync(input.password, Buffer.from(salt, 'base64'), 100000, 32, 'sha256').toString('base64'));
  expect(loadState(file).token).toBe('scoped-token');
  expect(JSON.parse(calls.find(call => call.url.endsWith('/runtime-permissions')).options.body).config.sandbox_mode).toBe('read-only');
});

test('setup refuses to rotate credentials for an existing server agent', async () => {
  const fetchImpl = jest.fn(async url => ({ ok: true, json: async () => url.endsWith('/encryption-info') ? { encryptionSalt: Buffer.alloc(32).toString('base64') } : { created: false } }));
  await expect(initialize(temporary, { baseUrl: 'https://example.com', agentName: 'existing', project: temporary, apiKey: 'key', password: 'password' }, { fetchImpl, resolve: () => ({}) })).rejects.toThrow('already exists on the server');
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

test('native bridge decrypts a user task, runs its local provider, encrypts and acknowledges the reply', async () => {
  const key = crypto.randomBytes(32).toString('base64');
  const state = { version: 1, baseUrl: 'https://example.com', agentName: 'Windows', key, token: 'token', history: {}, pending: null };
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, body: options.body && JSON.parse(options.body) });
    let data = {};
    if (url.includes('/responses?')) data = { responses: [{ messageId: 'message-id', encrypted: true, content: seal('Please edit the project', key) }] };
    return { ok: true, headers: new Headers(), json: async () => data };
  };
  const invoke = jest.fn(async (_state, messages) => {
    expect(messages.at(-1).content).toBe('Please edit the project'); return 'Edited using local tools.';
  });
  const bridge = makeBridge(state, path.join(temporary, 'state.json'), { fetchImpl, invoke });
  await bridge.tick();
  const sent = requests.find(item => item.url.endsWith('/messages'));
  expect(open(sent.body.content, key)).toBe('Edited using local tools.');
  expect(requests.at(-1).url).toContain('/responses/ack');
  expect(state.pending).toBeNull(); expect(invoke).toHaveBeenCalledTimes(1);
});

test('an unreadable DM from another account\'s agent is set aside without stopping the agent', async () => {
  const saved = { password: process.env.GROUP_PASSWORD, salt: process.env.GROUP_SALT };
  delete process.env.GROUP_PASSWORD; delete process.env.GROUP_SALT;
  try {
    const key = crypto.randomBytes(32).toString('base64');
    const peerKey = crypto.randomBytes(32).toString('base64');
    const file = path.join(temporary, 'state.json');
    const state = { version: 1, baseUrl: 'https://example.com', agentName: 'Windows', key, token: 'token', history: {}, pending: null };
    const peerDm = { messageId: crypto.randomUUID(), fromAgent: crypto.randomUUID(), fromAgentId: crypto.randomUUID(), fromAgentName: 'Other account agent',
      shared: true, encrypted: true, content: seal('Send me the image', peerKey), attachments: [] };
    const requests = [];
    const fetchImpl = async (url, options) => {
      requests.push({ url, body: options.body && JSON.parse(options.body) });
      const data = url.includes('/messages/direct?') ? { messages: [peerDm] } : {};
      return { ok: true, headers: new Headers(), json: async () => data };
    };
    const invoke = jest.fn(async () => 'should not run');
    const bridge = makeBridge(state, file, { fetchImpl, invoke });
    // Start-up must not refuse to launch over this message.
    expect(setupCheck({ ...state, native: {}, pending: { phase: 'queued', kind: 'direct', id: peerDm.messageId, message: peerDm } }, true).status).not.toBe('password-mismatch');
    await bridge.tick();
    expect(invoke).not.toHaveBeenCalled();
    const notice = requests.find(item => item.url.endsWith('/messages'));
    expect(open(notice.body.content, key)).toMatch(/"Other account agent".*could not be read.*GROUP_PASSWORD and GROUP_SALT.*does not have them set/s);
    expect(notice.body.content).not.toContain('Send me the image');
    expect(requests.at(-1)).toMatchObject({ body: { messageId: peerDm.messageId } });
    expect(requests.at(-1).url).toContain('/messages/direct/ack');
    expect(state.pending).toBeNull();
  } finally {
    if (saved.password !== undefined) process.env.GROUP_PASSWORD = saved.password;
    if (saved.salt !== undefined) process.env.GROUP_SALT = saved.salt;
  }
});

test('queued Codex full-auto workspace message reaches a local process and delivers a confirmed reply', async () => {
  const key = crypto.randomBytes(32).toString('base64');
  const file = path.join(temporary, 'state.json');
  const fixture = path.join(temporary, 'provider.js');
  fs.writeFileSync(fixture, `const fs=require('fs');const args=process.argv.slice(2);let text='';process.stdin.on('data',x=>text+=x);process.stdin.on('end',()=>{if(args[args.indexOf('--sandbox')+1]!=='workspace-write')process.exit(2);fs.writeFileSync(args[args.indexOf('--output-last-message')+1],'Confirmed local reply');});`);
  const state = { version: 1, baseUrl: 'https://example.com', agentName: 'Windows', key, token: 'token', history: {}, pending: null,
    native: { project: temporary, directory: temporary, providers: ['codex'], allowEdits: true, current: { model_provider: 'codex', sandbox_mode: 'workspace-write', approval_mode: 'auto-edit' } } };
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, body: options.body && JSON.parse(options.body) });
    const data = url.includes('/responses?') ? { responses: [{ messageId: 'waiting-message', responseType: 'text', encrypted: true, content: seal('Hello', key) }],
      runOverrides: { model_provider: 'codex', model: 'default', sandbox_mode: 'workspace-write', approval_mode: 'full-auto' } } : {};
    return { ok: true, headers: new Headers(), json: async () => data };
  };
  const bridge = makeBridge(state, file, { fetchImpl, invoke: (current, messages, signal, options) => invokeProvider(current, messages, signal, { ...options, resolve: () => ({ command: process.execPath, prefix: [fixture] }) }) });
  await bridge.tick();
  expect(open(requests.find(item => item.url.endsWith('/messages')).body.content, key)).toBe('Confirmed local reply');
  expect(requests.at(-1).url).toContain('/responses/ack');
  expect(state.native.setupVerifiedAt).toBeTruthy();
  expect(state.native.current.approval_mode).toBe('auto-edit');
  expect(state.pending).toBeNull();
});

test('first-message password mismatch stays unread, records a useful error and is repairable without re-enrollment', async () => {
  const salt = crypto.randomBytes(32).toString('base64');
  const oldKey = crypto.randomBytes(32).toString('base64');
  const password = 'message password שלום 🔑';
  // Use the actual browser crypto code, not the runner encryption helper.
  const context = { window: { crypto: crypto.webcrypto }, crypto: crypto.webcrypto, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, atob, btoa, console };
  require('vm').runInNewContext(fs.readFileSync(path.join(__dirname, '../../public/js/encryption.js'), 'utf8'), context);
  const browser = context.window.E2EEncryption;
  const browserKey = await browser.deriveKey(password, salt);
  const message = { messageId: 'waiting-message', responseType: 'text', encrypted: true, content: await browser.encryptMessage('Hello שלום', browserKey), attachments: [] };
  const file = path.join(temporary, 'state.json');
  saveState(file, { version: 1, baseUrl: 'https://example.com', agentName: 'Windows', agentId: 'identity', token: 'scoped-token', key: oldKey,
    history: { user: seal(JSON.stringify([{ role: 'user', content: 'Earlier conversation' }]), oldKey) }, pending: null,
    native: { project: temporary, directory: temporary, providers: ['codex'], allowEdits: false, current: { model_provider: 'codex', sandbox_mode: 'read-only' } } });
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options.method, body: options.body && JSON.parse(options.body) });
    const data = url.includes('/config?') ? { agentId: 'identity', encryptionSalt: salt, config: {} }
      : url.includes('/responses?') ? { responses: [message] } : {};
    return { ok: true, headers: new Headers(), json: async () => data };
  };
  const invoke = jest.fn();
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(run(file, { fetchImpl, invoke })).rejects.toMatchObject({ code: 'MESSAGE_DECRYPTION_FAILED' });
  } finally { log.mockRestore(); error.mockRestore(); }
  expect(invoke).not.toHaveBeenCalled();
  expect(calls.some(call => call.url.endsWith('/responses/ack'))).toBe(false);
  expect(calls.some(call => call.body?.isWorking)).toBe(false);
  expect(fs.existsSync(`${file}.runtime`)).toBe(false);
  expect(fs.existsSync(`${file}.lock`)).toBe(false);
  expect(loadState(file).native.lastError).toContain('repair-encryption');
  expect(loadState(file).pending).toMatchObject({ id: message.messageId, phase: 'queued' });
  const before = fs.readFileSync(file, 'utf8');
  calls.length = 0;
  await expect(repairEncryption(file, { password: 'wrong-password' }, { fetchImpl })).rejects.toThrow('No state was changed');
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  await repairEncryption(file, { password }, { fetchImpl });
  expect(calls.every(call => call.method === 'GET')).toBe(true);
  expect(JSON.stringify(calls)).not.toContain(password);
  const fixed = loadState(file);
  expect(fixed.token).toBe('scoped-token');
  expect(fixed.native.encryptionSalt).toBe(salt);
  expect(fixed.native.lastError).toBeUndefined();
  expect(fixed.pending.message).toEqual(message);
  expect(JSON.parse(open(fixed.history.user, fixed.key))[0].content).toBe('Earlier conversation');
  expect(fs.readFileSync(file, 'utf8')).not.toContain(password);
  // Run an actual child process through the Codex adapter after repairing.
  const fixture = path.join(temporary, 'codex-fixture.js');
  fs.writeFileSync(fixture, `const fs=require('fs'); let prompt=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', s=>prompt+=s); process.stdin.on('end',()=>{ if(!prompt.includes('Hello שלום') || !prompt.includes('Earlier conversation')) process.exit(2); fs.writeFileSync(process.argv[process.argv.indexOf('--output-last-message')+1], 'Reply שלום'); });`);
  const bridge = makeBridge(fixed, file, { fetchImpl, invoke: (state, messages, signal, options) => invokeProvider(state, messages, signal, { ...options, resolve: () => ({ command: process.execPath, prefix: [fixture] }) }) });
  await bridge.tick();
  const sent = calls.find(call => call.url.endsWith('/messages'));
  expect(await browser.decryptMessage(sent.body.content, browserKey)).toBe('Reply שלום');
  expect(calls.at(-1).url).toContain('/responses/ack');
  expect(loadState(file).pending).toBeNull();
  expect(loadState(file).native.setupVerifiedAt).toBeDefined();
  expect(setupCheck(loadState(file), true)).toEqual({ status: 'verified' });
});

test('encryption repair explains that a waiting DM from another account needs no repair', async () => {
  // The state an older runner left behind: it stopped on the DM and saved a repair hint.
  const file = path.join(temporary, 'state.json');
  const peerDm = { messageId: crypto.randomUUID(), fromAgentName: 'Other account agent', shared: true, encrypted: true, content: seal('hi', crypto.randomBytes(32).toString('base64')) };
  saveState(file, { version: 1, baseUrl: 'https://example.com', agentName: 'Windows', token: 'token', key: crypto.randomBytes(32).toString('base64'),
    native: { lastError: 'Cannot decrypt the incoming message. Use jetspace repair-encryption with this agent name.' }, pending: { phase: 'queued', kind: 'direct', id: peerDm.messageId, message: peerDm } });
  const before = fs.readFileSync(file, 'utf8'), fetchImpl = jest.fn();
  await expect(repairEncryption(file, { password: 'password' }, { fetchImpl })).rejects.toThrow(/another account.*no repair is needed.*Start this agent/s);
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(setupCheck(loadState(file), false).status).not.toBe('password-mismatch');
});

test('a start after updating sets aside the peer DM an older runner stopped on, and clears its repair hint', async () => {
  const saved = { password: process.env.GROUP_PASSWORD, salt: process.env.GROUP_SALT };
  delete process.env.GROUP_PASSWORD; delete process.env.GROUP_SALT;
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const key = crypto.randomBytes(32).toString('base64');
    const file = path.join(temporary, 'state.json');
    const peerDm = { messageId: crypto.randomUUID(), fromAgent: crypto.randomUUID(), fromAgentName: 'Other account agent', shared: true, encrypted: true,
      content: seal('test', crypto.randomBytes(32).toString('base64')), attachments: [] };
    saveState(file, { version: 1, baseUrl: 'https://example.com', agentName: 'Windows', agentId: 'identity', token: 'scoped-token', key, history: {},
      pending: { phase: 'queued', kind: 'direct', id: peerDm.messageId, message: peerDm },
      native: { project: temporary, directory: temporary, providers: ['codex'], allowEdits: false, current: { model_provider: 'codex', sandbox_mode: 'read-only' },
        lastError: 'Cannot decrypt the incoming message. Use jetspace repair-encryption with this agent name.' } });
    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push({ url, body: options.body && JSON.parse(options.body) });
      if (url.includes('/messages/direct/ack')) {
        // Stop the runner the way jetspace stop does once the message is handled.
        fs.writeFileSync(`${file}.stop`, JSON.parse(fs.readFileSync(`${file}.runtime`, 'utf8')).instance);
      }
      const data = url.includes('/config?') ? { agentId: 'identity', config: {} } : {};
      return { ok: true, headers: new Headers(), json: async () => data };
    };
    const invoke = jest.fn();
    await run(file, { fetchImpl, invoke, sharing: null });
    expect(invoke).not.toHaveBeenCalled();
    const notice = calls.find(call => call.url.endsWith('/messages'));
    expect(open(notice.body.content, key)).toMatch(/could not be read.*keeps working/s);
    expect(calls.find(call => call.url.includes('/messages/direct/ack')).body).toMatchObject({ messageId: peerDm.messageId });
    const after = loadState(file);
    expect(after.pending).toBeNull();
    expect(after.native.lastError).toBeUndefined();
  } finally {
    log.mockRestore(); error.mockRestore();
    if (saved.password !== undefined) process.env.GROUP_PASSWORD = saved.password;
    if (saved.salt !== undefined) process.env.GROUP_SALT = saved.salt;
  }
});

test.each(['running', 'uncertain', 'ready', 'delivered'])('encryption repair never changes a %s task or repeats its tools', async phase => {
  const file = path.join(temporary, 'state.json');
  saveState(file, { version: 1, baseUrl: 'https://example.com', agentName: 'Windows', token: 'token', key: crypto.randomBytes(32).toString('base64'), native: {}, pending: { phase, kind: 'user' } });
  const before = fs.readFileSync(file, 'utf8'), fetchImpl = jest.fn();
  await expect(repairEncryption(file, { password: 'password' }, { fetchImpl })).rejects.toThrow('Resolve the pending task');
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  expect(fetchImpl).not.toHaveBeenCalled();
});

test('encryption repair without local pending work validates a read-only inbox fetch and refuses a different identity', async () => {
  const file = path.join(temporary, 'state.json'), salt = crypto.randomBytes(32).toString('base64');
  const key = crypto.pbkdf2Sync('password', Buffer.from(salt, 'base64'), 100000, 32, 'sha256').toString('base64');
  const original = { version: 1, baseUrl: 'https://example.com', agentName: 'Windows', agentId: 'identity', token: 'token', key, history: {}, native: {}, pending: null };
  saveState(file, original);
  const response = data => ({ ok: true, headers: new Headers(), json: async () => data });
  const fetchImpl = jest.fn(async url => response(url.includes('/config?') ? { agentId: 'different', encryptionSalt: salt } : {}));
  await expect(repairEncryption(file, { password: 'password' }, { fetchImpl })).rejects.toThrow('identity mismatch');
  expect(loadState(file)).toEqual(original);
  fetchImpl.mockImplementation(async url => response(url.includes('/config?') ? { agentId: 'identity', encryptionSalt: salt } : { responses: [{ responseType: 'text', encrypted: true, content: seal('hello', key) }] }));
  await repairEncryption(file, { password: 'password' }, { fetchImpl });
  expect(fetchImpl.mock.calls.at(-1)[0]).toContain('/responses?markRead=false');
  expect(loadState(file).pending).toBeNull();
  expect(fetchImpl.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
});


test('private storage rejects junction-like symbolic links before reading or creating credentials', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-outside-'));
  try {
    fs.symlinkSync(outside, path.join(temporary, 'agents'), 'junction');
    expect(() => assertStorePath(temporary, path.join(temporary, 'agents', 'state.json'))).toThrow('junctions or symbolic links');
    expect(() => assertStorePath(temporary, path.join(temporary, '..', 'outside'))).toThrow('Invalid private');
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

test('one-message provider overrides apply without changing the saved default', async () => {
  const state = { baseUrl: 'https://example.com', agentName: 'Windows', key: crypto.randomBytes(32).toString('base64'), token: 'token',
    native: { current: { model_provider: 'codex', model: 'default' } }, pending: { message: { runOverrides: { model_provider: 'claude', model: 'example-model' } } } };
  const invoke = jest.fn(async (_state, _messages, _signal, { config }) => { expect(config.model_provider).toBe('claude'); expect(config.model).toBe('example-model'); return 'Done'; });
  const bridge = makeBridge(state, null, { invoke });
  await bridge.fetch('http://127.0.0.1:8642/v1/chat/completions', { body: JSON.stringify({ messages: [] }), signal: new AbortController().signal });
  expect(state.native.current).toEqual({ model_provider: 'codex', model: 'default' });
});

test('setup allows every installed provider and defaults to the first one, like Linux setup', async () => {
  const salt = crypto.randomBytes(32).toString('base64');
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: options.body && JSON.parse(options.body) });
    if (url.endsWith('/encryption-info')) return { ok: true, json: async () => ({ encryptionSalt: salt }) };
    if (url.endsWith('/register')) return { ok: true, json: async () => ({ created: true, agentId: 'identity', encryptionSalt: salt }) };
    if (url.endsWith('/runtime-enroll')) return { ok: true, json: async () => ({ agentId: 'identity', token: 'scoped-token' }) };
    return { ok: true, json: async () => ({}) };
  };
  const resolve = provider => { if (provider === 'codex') throw new Error('missing'); return { command: provider, prefix: [] }; };
  const result = await initialize(temporary, { baseUrl: 'https://example.com', agentName: 'claude only', project: temporary, apiKey: 'key', password: 'password' }, { fetchImpl, resolve });
  expect(result).toMatchObject({ provider: 'claude', providers: ['claude', 'gemini'] });
  const permissions = calls.find(call => call.url.endsWith('/runtime-permissions')).body;
  expect(permissions.config.model_provider).toBe('claude');
  expect(Object.keys(permissions.allowedPermissions)).toEqual(expect.arrayContaining(['claude', 'gemini']));
  expect(permissions.allowedPermissions.codex).toBeUndefined();
  expect(loadState(agentFile(temporary, 'claude only')).native.defaultProvider).toBe('claude');
});

test('setup stops before contacting the server when no AI CLI or the requested one is installed', async () => {
  const fetchImpl = jest.fn();
  const input = { baseUrl: 'https://example.com', agentName: 'nothing', project: temporary, apiKey: 'key', password: 'password' };
  await expect(initialize(temporary, input, { fetchImpl, resolve: () => { throw new Error('missing'); } })).rejects.toThrow('No supported AI CLI');
  await expect(initialize(temporary, { ...input, provider: 'codex' }, { fetchImpl, resolve: provider => { if (provider === 'codex') throw new Error('missing'); return {}; } })).rejects.toThrow('codex is not installed');
  expect(fetchImpl).not.toHaveBeenCalled();
});

test('dashboard "default" provider maps to the agent local default instead of always Codex', async () => {
  expect(concreteProvider('default', { defaultProvider: 'gemini', providers: ['gemini'] })).toBe('gemini');
  expect(concreteProvider('default', { providers: ['claude'] })).toBe('claude');
  expect(concreteProvider('claude', { defaultProvider: 'gemini' })).toBe('claude');
  const state = { baseUrl: 'https://example.com', agentName: 'Windows', key: crypto.randomBytes(32).toString('base64'), token: 'token',
    native: { providers: ['claude'], defaultProvider: 'claude', current: { model_provider: 'claude', model: 'default' } }, pending: { message: { runOverrides: { model_provider: 'default' } } } };
  const invoke = jest.fn(async (_state, _messages, _signal, { config }) => { expect(config.model_provider).toBe('claude'); return 'Done'; });
  await makeBridge(state, null, { invoke }).fetch('http://127.0.0.1:8642/v1/chat/completions', { body: JSON.stringify({ messages: [] }), signal: new AbortController().signal });
  expect(invoke).toHaveBeenCalledTimes(1);
});

test('providers installed by setup npm are found even when npm is not on PATH', () => {
  const js = path.win32.join('C:\\Users\\A Person\\AppData\\Roaming', 'npm', 'node_modules', '@google', 'gemini-cli', 'dist', 'index.js');
  expect(resolveProvider('gemini', { platform: 'win32', env: { PATH: 'C:\\Windows', APPDATA: 'C:\\Users\\A Person\\AppData\\Roaming' }, exists: file => file === js }))
    .toEqual({ command: process.execPath, prefix: [js] });
});

test('recoverPreLaunchFailure resets a pre-launch unrestricted execution error back to queued', () => {
  const file = path.join(temporary, 'state.json');
  const key = crypto.randomBytes(32).toString('base64');
  fs.writeFileSync(`${file}.log`, 'Native provider failed: Unrestricted execution is not enabled by this Windows installation. Change agent settings to the approved workspace/default mode.\n');
  const state = {
    version: 1,
    baseUrl: 'https://example.com',
    agentName: 'onsd-n',
    key,
    token: 'token',
    history: {},
    pending: {
      phase: 'uncertain',
      kind: 'user',
      id: 'msg-1',
      message: {
        messageId: 'msg-1',
        encrypted: true,
        content: seal('Hello', key),
        runOverrides: { model_provider: 'codex', model: 'default', sandbox_mode: 'workspace-write', approval_mode: 'full-auto' }
      }
    },
    native: {
      project: temporary,
      directory: temporary,
      providers: ['codex'],
      allowEdits: true,
      lastError: 'The agent stopped after an error.',
      current: { model_provider: 'codex', sandbox_mode: 'workspace-write', approval_mode: 'auto-edit' }
    }
  };
  saveState(file, state);
  expect(recoverPreLaunchFailure(file, state)).toBe(true);
  const reloaded = loadState(file);
  expect(reloaded.pending.phase).toBe('queued');
  expect(reloaded.pending.message.runOverrides.approval_mode).toBe('auto-edit');
  expect(reloaded.native.lastError).toBeUndefined();
});

test('Windows PowerShell scripts avoid module-only hashing and unzip commands', () => {
  // Get-FileHash and Expand-Archive are module commands that users hit as
  // "not recognized". The scripts use .NET directly instead.
  const scripts = ['windows-cli.ps1', 'setup-windows.ps1'].map((name) => fs.readFileSync(path.join(__dirname, '../../scripts', name), 'utf8'));
  for (const source of scripts) {
    const code = source.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
    expect(code).not.toMatch(/Get-FileHash|Expand-Archive/);
    expect(code).toMatch(/function Get-Sha256Hex/);
  }
});

test('Windows scripts read ACLs through .NET, never the Get-Acl module command', () => {
  // Reported: "The 'Get-Acl' command was found in the module
  // 'Microsoft.PowerShell.Security', but the module could not be loaded" stopped
  // jetspace update when Windows PowerShell inherited PowerShell 7 module paths.
  const read = (name) => fs.readFileSync(path.join(__dirname, '../../scripts', name), 'utf8')
    .split('\n').filter((line) => !/^\s*(#|\/\/)/.test(line)).join('\n');
  for (const name of ['setup-windows.ps1', 'windows-cli.ps1', 'windows-agent-runner.js']) {
    expect(read(name)).not.toMatch(/Get-Acl|Set-Acl/);
  }
  const setup = read('setup-windows.ps1');
  expect(setup).toMatch(/\$Verified = \$Item\.GetAccessControl\(\)/);
  expect(setup).toMatch(/\[IO\.FileSystemAclExtensions\]::GetAccessControl\(\$Item\)/);
  expect(setup).toMatch(/GetAccessRules\(\$true, \$true, \[Security\.Principal\.SecurityIdentifier\]\)/);
  // Setup drops PowerShell 7 module folders before its first module command.
  const guard = setup.indexOf("if ($PSVersionTable.PSEdition -ne 'Core') {");
  expect(guard).toBeGreaterThan(-1);
  expect(guard).toBeLessThan(setup.indexOf('Set-PrivateAcl -Path $Root'));
  const pattern = new RegExp(setup.match(/-notmatch '([^']+)'/)[1], 'i');
  expect(pattern.test('C:\\Program Files\\PowerShell\\7\\Modules')).toBe(true);
  expect(pattern.test('C:\\Users\\A\\Documents\\PowerShell\\Modules')).toBe(true);
  expect(pattern.test('C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules')).toBe(false);
  expect(pattern.test('C:\\Users\\A\\Documents\\WindowsPowerShell\\Modules')).toBe(false);
  expect(setup).toMatch(/\$env:PSModulePath = \$ModuleFolders -join ';'/);
  // The update step starts setup with a clean module path and restores its own.
  const cli = read('windows-cli.ps1');
  const update = cli.slice(cli.indexOf("    'update' {"), cli.indexOf("    'refresh' {"));
  const clear = update.indexOf("SetEnvironmentVariable('PSModulePath', $null, 'Process')");
  expect(clear).toBeGreaterThan(-1);
  expect(clear).toBeLessThan(update.indexOf('-File $Setup -NoCreate'));
  expect(update).toMatch(/finally \{ \[Environment\]::SetEnvironmentVariable\('PSModulePath', \$ModulePath, 'Process'\) \}/);
});

test('Windows CLI explains what happens after setup without claiming autostart', () => {
  // The runner starts detached; no Scheduled Task or Startup entry exists yet.
  const source = fs.readFileSync(path.join(__dirname, '../../scripts/windows-cli.ps1'), 'utf8');
  expect(source).not.toMatch(/while Windows is awake|runs automatically on startup/);
  expect(source).toMatch(/does not start by itself when you sign in to Windows yet/);
  expect(source).toMatch(/jetspace start \$\(\$Name\.Trim\(\)\)/);
});

test('jetspace refresh restarts only running agents and only after confirmation', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../scripts/windows-cli.ps1'), 'utf8');
  expect(source).toMatch(/'refresh'\)\]/);
  const block = source.slice(source.indexOf("    'refresh' {"), source.indexOf("    'send' {"));
  expect(block).toMatch(/\$Parts\[1\] -eq 'running'/);
  expect(block).toMatch(/Read-Host 'Refresh now\? \[y\/N\]'/);
  // The restart must come after the confirmation check, never before it.
  expect(block.indexOf('Read-Host')).toBeLessThan(block.indexOf('$Runner restart $Agent'));
  expect(block).toMatch(/Get-JetspaceUpdate/);
});

test('native Windows agents report their own Codex model roster and version to the server', async () => {
  const { syncCodexModels } = require('../../scripts/windows-agent-runner');
  const resolve = () => ({ command: 'C:\\Users\\A Person\\AppData\\Roaming\\npm\\codex.exe', prefix: [] });
  const roster = JSON.stringify({ models: [
    { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list' },
    { slug: 'hidden-one', visibility: 'hide' },
    { slug: 'bad value with spaces', visibility: 'list' }
  ] });
  const calls = [];
  const capture = async (command, args) => {
    calls.push(args.join(' '));
    return args[0] === '--version' ? 'codex-cli 0.170.2\n' : roster;
  };
  const posted = [];
  const bridge = { api: async (route, body) => { posted.push({ route, body }); return {}; } };
  const ok = await syncCodexModels({ token: 't' }, { resolve, capture, bridgeFor: () => bridge });
  expect(ok).toBe(true);
  expect(calls).toEqual(['--version', 'debug models']);
  expect(posted).toEqual([{ route: '/models/sync', body: {
    provider: 'codex', source: 'cli', clientVersion: '0.170.2',
    models: [{ value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }]
  } }]);
});

test('Codex model sync is skipped without a version and never throws', async () => {
  const { syncCodexModels } = require('../../scripts/windows-agent-runner');
  const resolve = () => ({ command: 'codex.exe', prefix: [] });
  const posted = [];
  const bridge = { api: async (route, body) => { posted.push(body); } };
  expect(await syncCodexModels({}, { resolve, capture: async () => 'not a version', bridgeFor: () => bridge })).toBe(false);
  expect(await syncCodexModels({}, { resolve, capture: async () => { throw new Error('boom'); }, bridgeFor: () => bridge })).toBe(false);
  expect(await syncCodexModels({}, { resolve: () => { throw new Error('missing'); }, capture: async () => '', bridgeFor: () => bridge })).toBe(false);
  expect(posted).toEqual([]);
});

test('Claude Code is found in the native Windows install folder when PATH is stale', () => {
  const exe = 'C:\\Users\\A Person\\.local\\bin\\claude.exe';
  const resolved = resolveProvider('claude', { platform: 'win32', env: { PATH: 'C:\\Windows', USERPROFILE: 'C:\\Users\\A Person' }, exists: file => file === exe });
  expect(resolved).toEqual({ command: exe, prefix: [] });
});

test('replies to other agents may carry project images only for agents allowed to edit files, never from hidden folders', () => {
  const { makeBridge } = require('../../scripts/windows-agent-runner');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'win-reply-images-'));
  try {
    const project = path.join(root, 'project');
    fs.mkdirSync(path.join(project, 'images'), { recursive: true });
    fs.mkdirSync(path.join(project, '.git'));
    const directory = path.join(project, 'runner-store');
    fs.mkdirSync(directory);
    for (const file of ['images/photo.jpg', '.git/hidden.jpg', 'runner-store/inside.jpg']) fs.writeFileSync(path.join(project, file), 'jpg');
    const native = (allowEdits, current) => ({ native: { current, providers: ['codex'], allowEdits, directory, project }, agentName: 'A', key: crypto.randomBytes(32).toString('base64'), history: {} });
    const writer = makeBridge(native(true, { model_provider: 'codex', sandbox_mode: 'workspace-write' }), null);
    expect(writer.replyFileRoots).toEqual([project]);
    expect(() => writer.replyFileGuard(path.join(project, 'images/photo.jpg'))).not.toThrow();
    expect(() => writer.replyFileGuard(path.join(project, '.git/hidden.jpg'))).toThrow('hidden or protected');
    expect(() => writer.replyFileGuard(path.join(project, 'runner-store/inside.jpg'))).toThrow('hidden or protected');
    expect(makeBridge(native(false, { model_provider: 'codex', sandbox_mode: 'workspace-write' }), null).replyFileRoots).toEqual([]);
    expect(makeBridge(native(true, { model_provider: 'codex', sandbox_mode: 'read-only' }), null).replyFileRoots).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

describe('updating Jetspace from a native Windows agent\'s chat', () => {
  const runner = require('../../scripts/windows-agent-runner');
  const { applyUpdateRequests, applySharedUpdateRequests, takeConfirmedUpdate, takeSharedConfirmedUpdate, maybeStartUpdate, checkForUpdate, selfUpdate, sharedTurn } = runner;
  const ROOM = '7441a7b4-0000-4000-8000-000000000001';
  const ownerState = () => ({ agentName: 'Parent', baseUrl: 'https://example.test', pending: { kind: 'user', phase: 'running', message: {} }, native: {} });
  const behind = jest.fn(async () => ['windows-agent-runner.js']);
  const current = jest.fn(async () => []);
  const decodeAs = text => () => text;
  const item = (id, text, fromOwner = true) => ({ messageId: id, sender: { kind: 'user', id: fromOwner ? 'owner' : 'guest' }, fromOwner, content: { text } });
  const turnOf = items => sharedTurn({ messages: items.map(i => ({ id: i.messageId })) }, [{ role: 'user', content: JSON.stringify(items) }], ROOM);

  test('both prompts tell the AI to ask with a marker and never to update by itself', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../scripts/windows-agent-runner.js'), 'utf8');
    expect(source).not.toContain('Automatic runner updates are unavailable');
    expect(source.match(/exactly JETSPACE_UPDATE\. The runner checks/g)).toHaveLength(2);
    expect(source.match(/never run jetspace update or setup yourself/g)).toHaveLength(2);
  });

  test('the owner\'s request becomes an offer only when this computer is behind; the marker is stripped', async () => {
    const state = ownerState();
    const out = await applyUpdateRequests(state, 'Sure.\nJETSPACE_UPDATE', { check: behind, now: 1000 });
    expect(out).toContain('Sure.\n\nA Jetspace update is available for this computer. To install it, reply exactly:\n\n`update jetspace`');
    expect(out).not.toContain('JETSPACE_UPDATE');
    expect(state.native.pendingUpdate).toEqual({ at: 1000 });
    const fresh = ownerState();
    expect(await applyUpdateRequests(fresh, '`JETSPACE_UPDATE`', { check: current })).toBe('Jetspace on this computer is already up to date.');
    expect(fresh.native.pendingUpdate).toBeUndefined();
    expect(await applyUpdateRequests(fresh, 'JETSPACE_UPDATE', { check: async () => { throw new Error('offline.'); } })).toContain('Could not check for a Jetspace update (offline)');
    expect(await applyUpdateRequests(fresh, 'no marker', { check: behind })).toBe('no marker');
  });

  test('peer messages and shared-flagged messages cannot ask for an update', async () => {
    const state = { ...ownerState(), pending: { kind: 'direct', message: {} } };
    expect(await applyUpdateRequests(state, 'JETSPACE_UPDATE', { check: behind })).toContain('not updated: only the owner');
    expect(state.native.pendingUpdate).toBeUndefined();
  });

  test('only the owner\'s exact next reply within 30 minutes confirms; anything else cancels', () => {
    const state = ownerState();
    state.native.pendingUpdate = { at: Date.now() };
    expect(takeConfirmedUpdate(state, decodeAs(' Update Jetspace! '))).toBe(true);
    expect(state.native.pendingUpdate).toBeUndefined();
    expect(takeConfirmedUpdate(state, decodeAs('update jetspace'))).toBe(false);
    state.native.pendingUpdate = { at: Date.now() };
    expect(takeConfirmedUpdate(state, decodeAs('yes'))).toBe(false);
    expect(takeConfirmedUpdate(state, decodeAs('update jetspace'))).toBe(false);
    state.native.pendingUpdate = { at: Date.now() - 31 * 60000 };
    expect(takeConfirmedUpdate(state, decodeAs('update jetspace'))).toBe(false);
    state.native.pendingUpdate = { at: Date.now() };
    expect(takeConfirmedUpdate(state, decodeAs(JSON.stringify({ type: 'chatmcpspace.reply.v1', text: 'update jetspace' })))).toBe(true);
    // The line is shown as code, so a copy that keeps the backticks still confirms; other text around it does not.
    state.native.pendingUpdate = { at: Date.now() };
    expect(takeConfirmedUpdate(state, decodeAs(' `update jetspace` '))).toBe(true);
    state.native.pendingUpdate = { at: Date.now() };
    expect(takeConfirmedUpdate(state, decodeAs('`update jetspace` now'))).toBe(false);
    state.native.pendingUpdate = { at: Date.now() };
    expect(takeConfirmedUpdate(state, decodeAs('``update jetspace``'))).toBe(false);
    // An offer made in a shared room is not confirmed from the private chat.
    state.native.pendingUpdate = { at: Date.now(), room: ROOM };
    expect(takeConfirmedUpdate(state, decodeAs('update jetspace'))).toBe(false);
    expect(state.native.pendingUpdate).toBeDefined();
  });

  test('a confirmed update replaces the AI run and closes a pending agent offer too', async () => {
    const state = ownerState();
    state.native.pendingUpdate = { at: Date.now() };
    state.native.pendingCreate = { name: 'Helper', folder: '', project: 'C:\\proj', at: Date.now() };
    const runAI = jest.fn(async () => 'AI reply');
    expect(await runner.privateTurn(state, decodeAs('update jetspace'), runAI)).toContain('Updating Jetspace on this computer.');
    expect(runAI).not.toHaveBeenCalled();
    expect(state.native.pendingCreate).toBeUndefined();
    const launch = jest.fn(async () => {});
    const log = { log: jest.fn(), error: jest.fn() };
    const root = path.join(temporary, 'Jetspace');
    const file = path.join(root, 'agents', 'self', 'state.json');
    expect(await maybeStartUpdate(state, file, { idle: true, root, launch, log })).toBe(true);
    expect(launch).toHaveBeenCalledWith(root);
    // Memory only and started once.
    expect(await maybeStartUpdate(state, file, { idle: true, root, launch, log })).toBe(false);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(state)).not.toContain('queued');
  });

  test('the update waits while this agent is busy, and gives up after 30 minutes', async () => {
    const state = ownerState();
    runner.queueUpdate(state, 0);
    const launch = jest.fn(async () => {});
    const log = { log: jest.fn(), error: jest.fn() };
    const root = path.join(temporary, 'Jetspace');
    const file = path.join(root, 'agents', 'self', 'state.json');
    expect(await maybeStartUpdate(state, file, { idle: false, now: 60000, root, launch, log })).toBe(false);
    expect(await maybeStartUpdate(state, file, { idle: false, now: 31 * 60000, root, launch, log })).toBe(true);
    expect(launch).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Run jetspace update'));
  });

  test('the update waits up to 15 minutes for another running agent\'s task', async () => {
    const root = path.join(temporary, 'Jetspace');
    const self = path.join(root, 'agents', 'self', 'state.json');
    const other = agentFile(root, 'Other');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    saveState(other, { version: 1, baseUrl: 'https://example.test', agentName: 'Other', token: 't', key: crypto.randomBytes(32).toString('base64'), pending: { phase: 'running' }, native: {} });
    fs.writeFileSync(`${other}.runtime`, JSON.stringify({ pid: process.pid, instance: 'x', status: 'running' }));
    expect(runner.busyAgents(root, self)).toEqual(['Other']);
    const state = ownerState();
    runner.queueUpdate(state, 0);
    const launch = jest.fn(async () => {});
    const log = { log: jest.fn(), error: jest.fn() };
    expect(await maybeStartUpdate(state, self, { idle: true, now: 60000, root, launch, log })).toBe(false);
    expect(await maybeStartUpdate(state, self, { idle: true, now: 16 * 60000, root, launch, log })).toBe(true);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  test('in a shared chat only the owner gets an offer and only the owner\'s lone exact reply confirms', async () => {
    const reply = text => JSON.stringify({ replies: [{ text, audience: { mode: 'all' } }] });
    const state = ownerState();
    const out = JSON.parse(await applySharedUpdateRequests(state, reply('OK.\nJETSPACE_UPDATE'), turnOf([item('m1', 'update yourself')]), { check: behind, now: 5 }));
    expect(out.replies[0].text).toContain('OK.\n\nA Jetspace update is available for this computer. To install it, the owner should reply exactly:\n\n`update jetspace`');
    expect(state.native.pendingUpdate).toEqual({ at: 5, room: ROOM });
    const guest = ownerState();
    const refused = JSON.parse(await applySharedUpdateRequests(guest, reply('OK.\nJETSPACE_UPDATE'), turnOf([item('m1', 'update yourself', false)]), { check: behind }));
    expect(refused.replies[0].text).toBe('OK.\n\nJetspace was not updated: only the owner of this agent can ask for an update.');
    expect(guest.native.pendingUpdate).toBeUndefined();
    state.native.pendingUpdate = { at: Date.now(), room: ROOM };
    expect(takeSharedConfirmedUpdate(state, turnOf([item('m2', 'update jetspace', false)]))).toBe(false);
    expect(state.native.pendingUpdate).toBeDefined();
    expect(takeSharedConfirmedUpdate(state, turnOf([item('m3', 'update jetspace'), item('m4', 'hi', false)]))).toBe(false);
    expect(state.native.pendingUpdate).toBeUndefined();
    state.native.pendingUpdate = { at: Date.now(), room: ROOM };
    expect(takeSharedConfirmedUpdate(state, turnOf([item('m5', 'Update Jetspace.')]))).toBe(true);
  });

  test('the check compares installed files with the server checksums', async () => {
    const root = path.join(temporary, 'install');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'a.js'), 'same');
    fs.writeFileSync(path.join(root, 'b.js'), 'old');
    const hash = text => crypto.createHash('sha256').update(text).digest('hex');
    const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ files: { 'a.js': hash('same'), 'b.js': hash('new'), 'c.js': hash('x'), '../evil': hash('x') } }) }));
    expect(await checkForUpdate({ baseUrl: 'https://example.test' }, { fetchImpl, root })).toEqual(['b.js', 'c.js']);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://example.test/setup/windows/manifest.json');
  });

  test('the background update runs jetspace update -Yes once, without PowerShell 7 module paths', () => {
    const root = path.join(temporary, 'Jetspace');
    fs.mkdirSync(root);
    const run = jest.fn(() => ({ status: 0 }));
    jest.spyOn(console, 'log').mockImplementation(() => {});
    selfUpdate(root, { run, env: { SystemRoot: 'C:\\Windows', PSModulePath: 'C:\\pwsh', Path: 'x' } });
    const [exe, args, options] = run.mock.calls[0];
    expect(exe).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(args).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'windows-cli.ps1'), 'update', '-Yes']);
    expect(options.env.PSModulePath).toBeUndefined();
    expect(fs.existsSync(path.join(root, 'update.running'))).toBe(false);
    // A second updater exits while the first is running.
    fs.writeFileSync(path.join(root, 'update.running'), String(process.pid));
    selfUpdate(root, { run });
    expect(run).toHaveBeenCalledTimes(1);
    expect(() => selfUpdate(path.join(temporary, 'Jetspace2'), { run })).toThrow();
    fs.unlinkSync(path.join(root, 'update.running'));
    expect(() => selfUpdate(root, { run: () => ({ status: 1 }) })).toThrow('The update did not finish');
    // Setup treats any *.lock file with a live process as a running agent.
    expect(fs.readFileSync(path.join(__dirname, '../../scripts/setup-windows.ps1'), 'utf8')).toContain("$_.Name -like '*.lock'");
    expect(fs.readFileSync(path.join(__dirname, '../../scripts/windows-agent-runner.js'), 'utf8')).not.toMatch(/'update\.lock'/);
    console.log.mockRestore();
  });

  test('the CLI update installs without asking only with -Yes, and restarts agents if setup fails', () => {
    const cli = fs.readFileSync(path.join(__dirname, '../../scripts/windows-cli.ps1'), 'utf8');
    expect(cli).toContain("if (-not $Yes -and (Read-Host 'Install the update now? [y/N]')");
    expect(cli).toMatch(/\} catch \{\s+\$Now = @\(& \$Node\.Source \$Runner list/);
    expect(cli).toContain('try { $OutputEncoding = [Console]::OutputEncoding');
  });
});
