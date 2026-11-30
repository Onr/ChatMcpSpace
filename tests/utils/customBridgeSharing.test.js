// Custom external-bridge agents (no agent CLI) used to be told to run
// agent-cli.sh --set-password, had no way to repair a wrong pairing password,
// and could never satisfy the sharing switch's runtime readiness gate.
// All keys and tokens here are synthetic fixtures.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Bridge, pair, seal, loadState, BRIDGE_RECOVERY_COMMAND } = require('../../scripts/external-agent-bridge');
const { SharedRunner, defaultExecutionMode } = require('../../scripts/shared-agent-runner');

const SALT = Buffer.alloc(32, 9).toString('base64');
const derive = password => crypto.pbkdf2Sync(password, Buffer.from(SALT, 'base64'), 100000, 32, 'sha256').toString('base64');
const RIGHT = 'fixture-right-password';
const RIGHT_KEY = derive(RIGHT);
const WRONG_KEY = derive('fixture-typo');

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-bridge-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); jest.restoreAllMocks(); });

function fixture({ key = WRONG_KEY, samples = [seal('owner marker', RIGHT_KEY)], salt = SALT, stateSalt } = {}) {
  const file = path.join(dir, 'bridge.json');
  const state = { version: 1, baseUrl: 'http://127.0.0.1:12345', agentName: 'custom', agentId: crypto.randomUUID(),
    token: 'fixture-token', key, history: {}, pending: null, ...(stateSalt ? { encryptionSalt: stateSalt } : {}) };
  const calls = [];
  const fetchImpl = jest.fn(async (url, options = {}) => {
    const route = String(url).replace(state.baseUrl, '');
    calls.push({ route, method: options.method, body: options.body ? JSON.parse(options.body) : undefined });
    let json = {};
    if (route === '/api/agent/encryption-samples' && samples === 'forbidden') {
      return new Response(JSON.stringify({ error: { code: 'FORBIDDEN_RESOURCE' } }), { status: 403 });
    }
    if (route === '/api/agent/encryption-samples') json = { samples };
    else if (route === '/api/agent/config?agentName=custom') json = { encryptionSalt: salt };
    else if (route.startsWith('/api/agent/config')) return new Response('{}', { status: 400 });
    return new Response(JSON.stringify(json), { status: 200 });
  });
  const bridge = new Bridge(state, { file, fetchImpl, runtimeKey: 'fixture' });
  return { file, state, calls, bridge, fetchImpl };
}

describe('pairing', () => {
  test('saves the account salt so the password can be repaired later', async () => {
    const file = path.join(dir, 'paired.json');
    const fetchImpl = jest.fn(async () => new Response(JSON.stringify({
      agent: { agentId: crypto.randomUUID(), name: 'custom' }, credential: { agentToken: 'fixture-token' },
      encryptionSalt: SALT, encryptionParams: { algorithm: 'PBKDF2', hash: 'SHA-256', iterations: 100000, keyLength: 256 }
    }), { status: 200 }));
    await pair(file, { CHATSPACE_URL: 'http://127.0.0.1:12345', CHATSPACE_PAIRING_CODE: 'FIXTURE', CHATSPACE_PASSWORD: RIGHT }, fetchImpl);
    const state = loadState(file);
    expect(state.encryptionSalt).toBe(SALT);
    expect(state.key).toBe(RIGHT_KEY);
  });
});

describe('password check and reset', () => {
  test('checkMessageKey distinguishes match, mismatch and nothing to check', async () => {
    expect(await fixture({ key: RIGHT_KEY }).bridge.checkMessageKey()).toBe('match');
    expect(await fixture({ key: WRONG_KEY }).bridge.checkMessageKey()).toBe('mismatch');
    expect(await fixture({ samples: [] }).bridge.checkMessageKey()).toBe('unknown');
  });

  test('set-password refuses a wrong password and changes nothing', async () => {
    const f = fixture();
    await expect(f.bridge.setMessageKey({ CHATSPACE_PASSWORD: 'still-wrong' })).rejects.toThrow(/does not match your messages/);
    expect(f.state.messageKey).toBeUndefined();
    expect(f.state.key).toBe(WRONG_KEY);
    expect(fs.existsSync(f.file)).toBe(false);
  });

  test('a server that still refuses the check is reported as unsupported, not as missing messages', async () => {
    const f = fixture({ samples: 'forbidden' });
    expect(await f.bridge.checkMessageKey()).toBe('unsupported');
    expect(f.bridge.stopped).toBeFalsy();
    await expect(f.bridge.setMessageKey({ CHATSPACE_PASSWORD: RIGHT })).rejects.toThrow(/does not let agent tokens check passwords/);
    expect(f.state.messageKey).toBeUndefined();
  });

  test('set-password refuses when there is no ciphertext to prove the password', async () => {
    const f = fixture({ samples: [] });
    await expect(f.bridge.setMessageKey({ CHATSPACE_PASSWORD: RIGHT })).rejects.toThrow(/nothing was changed/);
    expect(f.state.messageKey).toBeUndefined();
  });

  test('a verified password for a legacy state (no saved salt) is saved as messageKey only', async () => {
    const f = fixture();
    await f.bridge.setMessageKey({ CHATSPACE_PASSWORD: RIGHT });
    expect(f.calls.map(c => c.route)).toContain('/api/agent/config?agentName=custom');
    const saved = loadState(f.file);
    expect(saved.messageKey).toBe(RIGHT_KEY);
    // state.key wraps the shared-runtime identity and must never be rewritten.
    expect(saved.key).toBe(WRONG_KEY);
    expect(saved.encryptionSalt).toBe(SALT);
    expect(f.bridge.messageKey).toBe(RIGHT_KEY);
    // No password or key is ever sent to the server.
    expect(JSON.stringify(f.fetchImpl.mock.calls)).not.toContain(RIGHT);
    expect(JSON.stringify(f.fetchImpl.mock.calls)).not.toContain(RIGHT_KEY);
  });

  test('a saved salt avoids the config lookup; a raw key is also accepted', async () => {
    const f = fixture({ stateSalt: SALT });
    await f.bridge.setMessageKey({ CHATSPACE_ENCRYPTION_KEY: RIGHT_KEY });
    expect(f.calls.some(c => c.route.startsWith('/api/agent/config'))).toBe(false);
    expect(loadState(f.file).messageKey).toBe(RIGHT_KEY);
  });

  test('the stuck queued message decrypts after the reset and was never acknowledged', async () => {
    const f = fixture();
    f.state.pending = { id: 'm1', kind: 'user', phase: 'queued', message: { encrypted: true, content: seal('owner marker', RIGHT_KEY) } };
    let error;
    try { await f.bridge.completePending(); } catch (e) { error = e; }
    expect(error.code).toBe('ENCRYPTION_KEY_MISMATCH');
    expect(error.message).toContain('set-password');
    expect(error.message).not.toContain('agent-cli.sh');
    expect(f.calls.some(c => /ack/.test(c.route))).toBe(false);
    await f.bridge.setMessageKey({ CHATSPACE_PASSWORD: RIGHT });
    expect(f.bridge.decode(f.state.pending.message)).toBe('owner marker');
  });
});

describe('recovery copy', () => {
  test('custom bridges default to their own fix; agent-cli installs keep theirs', () => {
    expect(BRIDGE_RECOVERY_COMMAND).toContain('external-agent-bridge.js set-password');
    // The fix text must never suggest putting the password on the command line.
    expect(BRIDGE_RECOVERY_COMMAND).not.toMatch(/CHATSPACE_PASSWORD=/);
    expect(fixture().bridge.recoveryCommand).toBe(BRIDGE_RECOVERY_COMMAND);
    const managed = new Bridge(fixture().state, { file: path.join(dir, 'm.json'), recoveryCommand: 'bash "/x/agent-cli.sh" --set-password "knnn"' });
    expect(managed.recoveryCommand).toContain('agent-cli.sh');
    const runner = new SharedRunner(fixture().bridge, [{ provider: 'p', model: 'm', url: 'http://127.0.0.1:8642/v1', isolatedConversations: true }], {});
    expect(runner.recoveryFix()).toBe(BRIDGE_RECOVERY_COMMAND);
    expect(new SharedRunner(managed, [{ provider: 'p', model: 'm', command: ['true'] }], { recoveryCommand: 'agent-cli fix' }).recoveryFix()).toBe('agent-cli fix');
  });
});

describe('shared runtime for a custom bridge', () => {
  const profiles = [{ provider: 'hermes', model: 'hermes-agent', url: 'http://127.0.0.1:8642/v1', apiKeyEnv: 'EXTERNAL_AGENT_API_KEY', isolatedConversations: true }];

  test('an HTTP profile defaults to trusted mode, which needs no execution device', () => {
    expect(defaultExecutionMode({}, profiles)).toBe('trusted');
    expect(defaultExecutionMode({}, [{ executor: 'rootless-podman' }])).toBe('restricted');
  });

  test('the runner registers the runtime the sharing switch waits for, using the existing bridge state', async () => {
    const f = fixture({ key: RIGHT_KEY });
    f.state.shared = { runtimeId: crypto.randomUUID(), pending: null, privateExecution: null };
    const runner = new SharedRunner(f.bridge, profiles, { fetchImpl: f.fetchImpl, protocolVersion: 2,
      executionMode: defaultExecutionMode({}, profiles) });
    await runner.register();
    const registration = f.calls.find(c => c.route === '/api/agent/shared/runtime');
    expect(registration).toBeDefined();
    expect(registration.body).toMatchObject({ protocol: 2, executionMode: 'trusted', followsAgentConfig: false,
      profiles: [{ provider: 'hermes', model: 'hermes-agent' }] });
    expect(registration.body.deviceId).toBeUndefined();
    // Only provider/model reach the server, never the local URL or key name.
    expect(JSON.stringify(registration.body)).not.toContain('8642');
  });
});
