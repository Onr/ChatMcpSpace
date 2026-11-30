// Browser-first recovery from a wrong saved decryption key, end to end with
// real crypto: the runner stays online and asks, the owner's browser checks
// and seals its unlocked key to the agent identity, the runner proves it on
// the waiting message and answers. No password or plaintext key is ever sent.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const C = require('../../public/js/shared-crypto');
const recovery = require('../../public/js/agent-key-recovery');
const { Bridge, seal, open } = require('../../scripts/external-agent-bridge');
const { SharedRunner, createIdentityPin, checkIdentityPin } = require('../../scripts/shared-agent-runner');

const SALT = Buffer.alloc(32, 7).toString('base64');
const derive = password => crypto.pbkdf2Sync(password, Buffer.from(SALT, 'base64'), 100000, 32, 'sha256').toString('base64');
const PASSWORD = 'fixture-account-password';
const ACCOUNT_KEY = derive(PASSWORD);
const WRONG_KEY = derive('fixture-typo');
const OTHER_KEY = derive('fixture-other-account');

let dir;
beforeAll(() => { global.crypto = crypto.webcrypto; });
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-key-recovery-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); jest.restoreAllMocks(); });

const browserKey = b64 => crypto.webcrypto.subtle.importKey('raw', Buffer.from(b64, 'base64'), 'AES-GCM', true, ['encrypt', 'decrypt']);

async function fixture({ keyRecoverySupported = true, pinned = true } = {}) {
  const file = path.join(dir, 'agent.json');
  const agentId = crypto.randomUUID();
  const state = {
    version: 1, baseUrl: 'http://127.0.0.1:12345', agentName: 'helper', agentId,
    token: 'fixture', key: WRONG_KEY, history: {}, pending: null,
    shared: { runtimeId: crypto.randomUUID(), pending: null, privateExecution: null }
  };
  state.shared.identity = await C.identity(await C.aes(state.key), 'agent:' + agentId);
  const inbox = [{ messageId: crypto.randomUUID(), encrypted: true, content: seal('Please summarize', ACCOUNT_KEY) }];
  // pinned: the runner published its pin earlier, while its key still matched.
  const server = { request: null, calls: [], pin: pinned ? await createIdentityPin(ACCOUNT_KEY, agentId, state.shared.identity.publicKey) : null,
    ownerSamples: [seal('earlier', ACCOUNT_KEY)] };
  const fetchImpl = jest.fn(async (url, options = {}) => {
    const route = String(url).replace(state.baseUrl, '');
    const body = options.body ? JSON.parse(options.body) : undefined;
    server.calls.push({ route, method: options.method || 'GET', body, raw: options.body || '' });
    const reply = (json, status = 200) => new Response(JSON.stringify(json), { status });
    if (route.startsWith('/api/agent/responses?')) return reply({ responses: inbox.splice(0, 1) });
    if (route.startsWith('/api/agent/messages/direct?')) return reply({ messages: [] });
    if (route === '/api/agent/shared/acquire') return reply({ config: { model_provider: 'test', model: 'test' } });
    if (route === '/api/agent/encryption-samples') return reply({ samples: [] });
    if (route === '/api/agent/encryption-samples?from=owner') return reply({ samples: server.ownerSamples });
    if (route.startsWith('/api/agent/shared/key-recovery')) {
      if (!keyRecoverySupported) return reply({ error: { message: 'Not found' } }, 404);
      if (route === '/api/agent/shared/key-recovery/identity-pin') {
        if (options.method === 'PUT') { server.pin = body.pin; return reply({ ok: true }); }
        return reply({ pin: server.pin });
      }
      if (route === '/api/agent/shared/key-recovery' && options.method === 'POST') {
        if (!server.request || server.request.status === 'applied') server.request = { requestId: crypto.randomUUID(), status: 'pending' };
        return reply({ request: server.request });
      }
      if (route === '/api/agent/shared/key-recovery') return reply({ request: server.request && server.request.status !== 'applied' ? server.request : null });
      const result = /\/key-recovery\/([^/]+)\/result$/.exec(route);
      if (result) {
        server.request = { requestId: result[1], status: body.status, reason: body.reason || null };
        return reply({ ok: true });
      }
    }
    return reply({});
  });
  const make = async () => {
    const bridge = new Bridge(state, { file, runtimeKey: 'managed-local', sharedFiles: true });
    const runner = new SharedRunner(bridge, [{ provider: 'test', model: 'test', command: ['node', 'unused'] }], {
      fetchImpl, invoke: jest.fn(async () => 'Summary ready'), recoveryCommand: null
    });
    runner.register = jest.fn().mockResolvedValue();
    runner.sharedTurn = jest.fn().mockResolvedValue(false);
    bridge.heartbeat = jest.fn().mockResolvedValue();
    runner.agentId = agentId;
    runner.privateKey = await C.privateKey(await C.aes(state.key), state.shared.identity.privateKey, 'agent:' + agentId);
    return runner;
  };
  // What the owner's browser sees from GET /api/user/shared/key-recovery.
  const ownerView = (runtimeLive = true) => ({
    ...server.request, agentId, agentName: 'helper', runtimeLive,
    agentPublicKey: runtimeLive ? state.shared.identity.publicKey : null, identityPin: server.pin,
    context: recovery.context(agentId, server.request.requestId)
  });
  // The browser delivery endpoint, as relayed by the server.
  const deliver = async sealed => { server.request = { ...server.request, status: 'delivered', ...sealed }; };
  const route = name => server.calls.filter(c => c.route === name);
  return { state, server, make, ownerView, deliver, route, agentId };
}

const notices = f => f.route('/api/agent/messages').filter(c => c.body?.encrypted === false);

test('healthy online runner: browser sends the key, runner verifies it and answers the waiting message', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  const f = await fixture();
  const runner = await f.make();
  await runner.tick();

  const [notice] = notices(f);
  expect(notice.body.content).toContain('Send decryption key');
  expect(notice.body.content).toContain('No terminal is needed while it stays online');
  expect(notice.body.content).not.toMatch(/fingerprint/i); // no manual comparison step
  expect(notice.body.content.indexOf('Send decryption key')).toBeLessThan(notice.body.content.indexOf('set-password'));
  expect(f.server.request.status).toBe('pending');
  expect(f.state.pending.phase).toBe('queued');

  // Still waiting, still online: ticks keep polling without re-acquiring.
  await runner.tick();
  expect(f.route('/api/agent/shared/acquire')).toHaveLength(1);

  // Owner browser: unlocked key matches the account's ciphertext, so it is sealed and sent.
  const unlocked = await browserKey(ACCOUNT_KEY);
  const local = await recovery.checkLocalKey({ getKey: async () => unlocked, samples: async () => [seal('earlier', ACCOUNT_KEY)],
    matches: async (key, samples) => { const raw = Buffer.from(await crypto.webcrypto.subtle.exportKey('raw', key)).toString('base64'); return samples.some(x => { try { open(x, raw); return true; } catch (_) { return false; } }); } });
  expect(local.status).toBe('match');
  const view = f.ownerView();
  expect(recovery.describe(view, local.status)).toMatchObject({ send: true });
  await f.deliver(await recovery.seal(C, local.key, view));

  await runner.tick(); // adopts the key and answers in the same tick
  const replies = f.route('/api/agent/messages').filter(c => c.body?.encrypted === true);
  expect(replies).toHaveLength(1);
  expect(open(replies[0].body.content, ACCOUNT_KEY)).toBe('Summary ready');
  expect(f.state.pending).toBeNull();
  expect(f.state.messageKey).toBe(ACCOUNT_KEY);
  expect(f.state.key).toBe(WRONG_KEY); // still wraps the shared identity
  expect(f.server.request.status).toBe('applied');
  expect(f.route('/api/agent/shared/acquire')).toHaveLength(2);
  expect(recovery.describe({ ...f.ownerView(), status: 'applied' })).toMatchObject({ tone: 'ok', dismiss: true });

  // Nothing sent to the server contains the plaintext key or the password.
  const wire = JSON.stringify(f.server.calls.map(c => c.raw)) + JSON.stringify(f.server.request);
  expect(wire).not.toContain(ACCOUNT_KEY);
  expect(wire).not.toContain(PASSWORD);
}, 30000);

test('wrong local unlock key: the browser refuses to send it, and a wrong key that is sent anyway is rejected', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const f = await fixture();
  const runner = await f.make();
  await runner.tick();

  const wrong = await browserKey(OTHER_KEY);
  const local = await recovery.checkLocalKey({ getKey: async () => wrong, samples: async () => ['x'], matches: async () => false });
  expect(local.status).toBe('mismatch');
  expect(recovery.describe(f.ownerView(), local.status)).toMatchObject({ unlock: true });
  expect(recovery.describe(f.ownerView(), local.status).send).toBeUndefined();
  expect((await recovery.checkLocalKey({ getKey: async () => null })).status).toBe('locked');

  // A stale or altered browser key that reaches the runner changes nothing.
  await f.deliver(await recovery.seal(C, wrong, f.ownerView()));
  await runner.tick();
  expect(f.server.request).toMatchObject({ status: 'rejected', reason: 'mismatch' });
  expect(f.state.messageKey).toBeUndefined();
  expect(f.state.pending.phase).toBe('queued');
  expect(recovery.describe(f.ownerView(), undefined)).toMatchObject({ send: true, tone: 'warn' });
  expect(recovery.describe(f.ownerView(), undefined).text).toMatch(/does not match/);

  // An envelope sealed for a different request is not accepted either.
  await f.deliver(await recovery.seal(C, await browserKey(ACCOUNT_KEY), { ...f.ownerView(), requestId: crypto.randomUUID() }));
  await runner.tick();
  expect(f.server.request).toMatchObject({ status: 'rejected', reason: 'invalid' });
  expect(f.state.messageKey).toBeUndefined();
}, 30000);

test('offline runner: the browser offers no send button and points to the exceptional terminal fallback', () => {
  const view = recovery.describe({ agentName: 'helper', status: 'pending', runtimeLive: false, identityPin: { v: 1 } }, 'match');
  expect(view).toMatchObject({ help: true, tone: 'warn' });
  expect(view.send).toBeUndefined();
  expect(view.text).toMatch(/offline/);
  return expect(recovery.seal(C, null, { agentPublicKey: null })).rejects.toThrow(/offline/);
});

test('restart and retry: a restarted runner resumes the same request, picks up the key and does not repeat the notice', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  const f = await fixture();
  await (await f.make()).tick();
  const firstRequest = f.server.request.requestId;
  // Owner sends the key while the runner is restarting.
  await f.deliver(await recovery.seal(C, await browserKey(ACCOUNT_KEY), f.ownerView()));

  const restarted = await f.make();
  await restarted.tick(); // re-acquires, fails with the old key, resumes the request
  expect(f.server.request.requestId).toBe(firstRequest);
  expect(notices(f)).toHaveLength(1);
  await restarted.tick(); // picks up the delivered key and answers
  expect(f.state.pending).toBeNull();
  expect(f.state.messageKey).toBe(ACCOUNT_KEY);
  expect(f.server.request.status).toBe('applied');
}, 30000);

test('a server without browser recovery keeps the terminal instructions', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const f = await fixture({ keyRecoverySupported: false });
  const runner = await f.make();
  await runner.tick();
  const [notice] = notices(f);
  expect(notice.body.content).toContain('On that computer, run:');
  expect(notice.body.content).not.toContain('Send decryption key');
  await runner.tick();
  expect(f.route('/api/agent/shared/key-recovery').length).toBe(1); // no polling loop against a server that lacks it
});

// Identity continuity without a terminal step: only the agent's runner writes
// its pin, from its local public key, after its key opened owner-written
// ciphertext. The browser checks pins and never creates one, so it never seals
// the account key to a public key the server chose.
describe('agent identity pin', () => {
  const rsa = async label => (await C.identity(await C.newKey(), label)).publicKey;
  let realKey, agentId, genuine, impostor;
  beforeAll(async () => {
    realKey = await browserKey(ACCOUNT_KEY);
    agentId = crypto.randomUUID();
    genuine = await rsa('genuine');
    impostor = await rsa('impostor');
  }, 30000);

  test('runner-made pins check in the browser: trusted, substituted, tampered, other account key, other agent; ChatMCP cannot forge one', async () => {
    const pin = await createIdentityPin(ACCOUNT_KEY, agentId, genuine);
    expect(JSON.stringify(pin)).not.toContain(ACCOUNT_KEY);
    expect(await recovery.checkPin(realKey, agentId, genuine, null)).toBe('missing');
    expect(await recovery.checkPin(realKey, agentId, genuine, pin)).toBe('trusted');
    expect(await checkIdentityPin(ACCOUNT_KEY, agentId, genuine, pin)).toBe('trusted');
    expect(await recovery.checkPin(realKey, agentId, impostor, pin)).toBe('substituted');
    const flipped = Buffer.from(pin.data, 'base64'); flipped[3] ^= 1;
    expect(await recovery.checkPin(realKey, agentId, genuine, { ...pin, data: flipped.toString('base64') })).toBe('unreadable');
    expect(await recovery.checkPin(await browserKey(OTHER_KEY), agentId, genuine, pin)).toBe('unreadable');
    expect(await recovery.checkPin(realKey, crypto.randomUUID(), genuine, pin)).toBe('unreadable');
    // Without the account key a forged pin for the impostor does not verify.
    const forged = await createIdentityPin(OTHER_KEY, agentId, impostor);
    expect(await recovery.checkPin(realKey, agentId, impostor, forged)).toBe('unreadable');
    expect(recovery.createPin).toBeUndefined(); // the browser has no way to make a pin
  }, 30000);

  // Owner browser against a fake ChatMCP API. Any pin write is a failure.
  function browser({ publicKey = genuine, pin = null, remembered = new Set(), local = 'match' } = {}) {
    const server = { pin, publicKey, posts: [], writes: [] };
    const req = () => ({ requestId: 'req-1', agentId, agentName: 'helper', status: 'pending', runtimeLive: true,
      agentPublicKey: server.publicKey, identityPin: server.pin, context: recovery.context(agentId, 'req-1') });
    const api = jest.fn(async (method, route, body) => {
      if (method === 'GET' && route === '') return { requests: [req()] };
      if (method === 'GET' && route === '/identities') return { identities: [{ agentId, agentName: 'helper', publicKey: server.publicKey, identityPin: server.pin }] };
      if (method === 'POST' && route === '/req-1') { server.posts.push(body); return { ok: true }; }
      server.writes.push({ method, route, body });
      throw new Error('unexpected ' + method + route);
    });
    const ui = recovery.create({ C, api, subtle: crypto.webcrypto.subtle, remembered,
      getKey: async () => realKey, samples: async () => (local === 'unverifiable' ? [] : ['x']), matches: async key => key === realKey, onError: jest.fn() });
    return { ui, server, req };
  }

  test('unpinned agent: the browser fails closed. Nothing is sealed or sent, no pin is made, and the card points to the terminal fallback', async () => {
    const { ui, server, req } = browser();
    await ui.noteIdentities();
    await ui.send(req());
    expect(server.posts).toHaveLength(0);
    expect(server.writes).toHaveLength(0);
    expect(ui.state.trust[agentId]).toBe('unpinned');
    for (const trust of [undefined, 'unpinned']) {
      const view = recovery.describe(req(), 'match', trust);
      expect(view.send).toBeFalsy();
      expect(view).toMatchObject({ help: true, tone: 'warn' });
    }
  }, 30000);

  test('first-seen substituted key with no pin: still nothing sent (the old first-sight hole)', async () => {
    const { ui, server, req } = browser({ publicKey: impostor });
    await ui.send(req());
    expect(server.posts).toHaveLength(0);
    expect(server.writes).toHaveLength(0);
  }, 30000);

  test('an unverifiable browser key never creates a pin and sends nothing to an unpinned agent', async () => {
    const { ui, server, req } = browser({ local: 'unverifiable' });
    await ui.noteIdentities();
    await ui.send(req());
    expect(server.posts).toHaveLength(0);
    expect(server.writes).toHaveLength(0);
  }, 30000);

  test('runner-pinned agent: the browser verifies the pin and sends; the sealed key opens only for that identity', async () => {
    const { ui, server, req } = browser({ pin: await createIdentityPin(ACCOUNT_KEY, agentId, genuine) });
    await ui.send(req());
    expect(server.posts).toHaveLength(1);
    expect(server.writes).toHaveLength(0);
    expect(ui.state.trust[agentId]).toBe('trusted');
  }, 30000);

  test('a server-substituted key with a genuine pin is refused, with no send and no reset option', async () => {
    const { ui, server, req } = browser({ pin: await createIdentityPin(ACCOUNT_KEY, agentId, genuine), publicKey: impostor });
    await ui.send(req());
    expect(server.posts).toHaveLength(0);
    expect(ui.state.trust[agentId]).toBe('substituted');
    const view = recovery.describe(req(), 'match', 'substituted');
    expect(view.send || view.reset).toBeFalsy();
    expect(ui.resetTrust).toBeUndefined();
  }, 30000);

  test('a tampered pin is refused and never replaced from the browser', async () => {
    const pin = await createIdentityPin(ACCOUNT_KEY, agentId, genuine);
    const flipped = Buffer.from(pin.data, 'base64'); flipped[5] ^= 1;
    const { ui, server, req } = browser({ pin: { ...pin, data: flipped.toString('base64') } });
    await ui.send(req());
    expect(server.posts).toHaveLength(0);
    expect(server.writes).toHaveLength(0);
    const view = recovery.describe(req(), 'match', ui.state.trust[agentId]);
    expect(view).toMatchObject({ help: true });
    expect(view.send || view.reset).toBeFalsy();
  }, 30000);

  test('a pin the server dropped is noticed by a browser that saw it', async () => {
    const { ui, server, req } = browser({ remembered: new Set([agentId]), publicKey: impostor });
    await ui.send(req());
    expect(ui.state.trust[agentId]).toBe('removed');
    expect(server.posts).toHaveLength(0);
    expect(server.writes).toHaveLength(0);
  }, 30000);
});

describe('runner publishes its own pin', () => {
  const pinWrites = f => f.server.calls.filter(c => c.route === '/api/agent/shared/key-recovery/identity-pin' && c.method === 'PUT');

  test('with a matching key: publishes from its LOCAL public key; keeps a trusted pin; replaces an unreadable one', async () => {
    const f = await fixture({ pinned: false });
    f.state.messageKey = ACCOUNT_KEY;
    const runner = await f.make();
    expect(await runner.pinIdentity()).toBe('published');
    expect(pinWrites(f)).toEqual([expect.objectContaining({ body: expect.objectContaining({ replace: false }) })]);
    expect(await recovery.checkPin(await browserKey(ACCOUNT_KEY), f.agentId, f.state.shared.identity.publicKey, f.server.pin)).toBe('trusted');
    expect(await runner.pinIdentity()).toBe('kept');
    expect(pinWrites(f)).toHaveLength(1);
    const flipped = Buffer.from(f.server.pin.data, 'base64'); flipped[2] ^= 1;
    f.server.pin = { ...f.server.pin, data: flipped.toString('base64') };
    expect(await runner.pinIdentity()).toBe('published');
    expect(pinWrites(f)[1].body.replace).toBe(true);
    expect(JSON.stringify(f.server.calls.map(c => c.raw))).not.toContain(ACCOUNT_KEY);
  }, 30000);

  test('with a wrong key, or no owner ciphertext to check, it never pins or overwrites', async () => {
    const f = await fixture(); // genuine pin exists; runner key is WRONG_KEY
    const before = f.server.pin;
    const runner = await f.make();
    expect(await runner.pinIdentity()).toBe('unverified');
    f.server.ownerSamples = [];
    f.state.messageKey = ACCOUNT_KEY;
    expect(await runner.pinIdentity()).toBe('unverified');
    expect(pinWrites(f)).toHaveLength(0);
    expect(f.server.pin).toBe(before);
  }, 30000);

  test('an unpinned agent with a wrong key gets the terminal notice, not a browser send prompt', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const f = await fixture({ pinned: false });
    const runner = await f.make();
    await runner.tick();
    const [notice] = notices(f);
    expect(notice.body.content).toContain('On that computer, run:');
    expect(notice.body.content).not.toContain('Send decryption key');
    expect(pinWrites(f)).toHaveLength(0);
  }, 30000);

  test('a runner that started before the owner wrote anything pins after it opens the first owner message, once', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const f = await fixture({ pinned: false });
    f.state.messageKey = ACCOUNT_KEY; // correct key, freshly paired
    f.server.ownerSamples = [];
    const runner = await f.make();
    expect(await runner.pinIdentity()).toBe('unverified'); // startup: nothing to check yet
    f.server.ownerSamples = [seal('Please summarize', ACCOUNT_KEY)];
    await runner.tick(); // opens and answers the owner's message
    expect(f.route('/api/agent/messages').filter(c => c.body?.encrypted === true)).toHaveLength(1);
    expect(pinWrites(f)).toHaveLength(1);
    expect(await recovery.checkPin(await browserKey(ACCOUNT_KEY), f.agentId, f.state.shared.identity.publicKey, f.server.pin)).toBe('trusted');
    await runner.tick();
    expect(f.route('/api/agent/shared/key-recovery/identity-pin').filter(c => c.method === 'GET')).toHaveLength(1);
  }, 30000);

  test('after a browser recovery is applied, the runner publishes a pin under the recovered key', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const f = await fixture();
    f.server.pin = { ...f.server.pin, data: Buffer.alloc(40, 1).toString('base64') }; // stale/garbled
    // Browser cannot use a garbled pin, so for this case give the browser the genuine one.
    const genuinePin = await createIdentityPin(ACCOUNT_KEY, f.agentId, f.state.shared.identity.publicKey);
    const runner = await f.make();
    await runner.tick();
    await f.deliver(await recovery.seal(C, await browserKey(ACCOUNT_KEY), { ...f.ownerView(), identityPin: genuinePin }));
    await runner.tick();
    expect(f.state.messageKey).toBe(ACCOUNT_KEY);
    expect(pinWrites(f)).toHaveLength(1);
    expect(await recovery.checkPin(await browserKey(ACCOUNT_KEY), f.agentId, f.state.shared.identity.publicKey, f.server.pin)).toBe('trusted');
  }, 30000);
});
