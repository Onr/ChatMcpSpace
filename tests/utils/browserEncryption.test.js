const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { messageKey, initialize, agentFile } = require('../../scripts/windows-agent-runner');
const source = fs.readFileSync(path.join(__dirname, '../../public/js/encryption.js'), 'utf8');
function fixture() {
  const storage = () => { const map = new Map(); return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) }; };
  let salt = crypto.randomBytes(32).toString('base64');
  const samples = [];
  const fetch = jest.fn(async () => ({ ok: true, json: async () => ({ samples }) }));
  const context = { window: { crypto: crypto.webcrypto, dispatchEvent: jest.fn() }, document: { getElementById: id => id === 'dashboardRoot' ? { getAttribute: () => salt } : null }, localStorage: storage(), sessionStorage: storage(), fetch, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, atob, btoa, Event: class Event {}, console };
  vm.runInNewContext(source, context);
  return { ...context, api: context.window.E2EEncryption, samples, salt: () => salt, switchAccount: () => { salt = crypto.randomBytes(32).toString('base64'); } };
}

test('each account keeps its own key and clearing one preserves the other account', async () => {
  const f = fixture(), saltA = f.salt();
  const keyA = await f.api.deriveKey('account A', saltA);
  await f.api.storeEncryptionKey(keyA);
  const ciphertext = await f.api.encryptMessage('private A', keyA);
  f.switchAccount();
  expect(await f.api.getStoredEncryptionKey()).toBeNull();
  const keyB = await f.api.deriveKey('account B', f.salt());
  await f.api.storeEncryptionKey(keyB);
  f.api.clearEncryptionKey();
  expect(f.localStorage.getItem('encryptionKey:' + saltA)).toBeTruthy();
  const bytes = Buffer.from(f.localStorage.getItem('encryptionKey:' + saltA), 'base64');
  const imported = await crypto.webcrypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt']);
  expect(await f.api.decryptMessage(ciphertext, imported)).toBe('private A');
});

test('legacy keys migrate only if a ciphertext from the signed-in account decrypts', async () => {
  const f = fixture(), key = await f.api.deriveKey('old password', f.salt());
  const raw = Buffer.from(await crypto.webcrypto.subtle.exportKey('raw', key)).toString('base64');
  f.localStorage.setItem('encryptionKey', raw);
  expect(await f.api.getStoredEncryptionKey()).toBeNull(); // New account has no messages.
  expect(f.localStorage.getItem(f.api.encryptionStorageKey())).toBeNull();
  f.samples.push(await f.api.encryptMessage('existing conversation', key));
  const migrated = await f.api.getStoredEncryptionKey();
  expect(migrated.extractable).toBe(false);
  expect(await f.api.decryptMessage(f.samples[0], migrated)).toBe('existing conversation');
  expect(f.localStorage.getItem(f.api.encryptionStorageKey())).toBe(raw);
  f.switchAccount();
  const otherKey = await f.api.deriveKey('different account', f.salt());
  f.samples.splice(0, 1, await f.api.encryptMessage('other person', otherKey));
  expect(await f.api.getStoredEncryptionKey()).toBeNull();
  for (const [, options] of f.fetch.mock.calls) expect(options.body).toBeUndefined();
});

test('connection codes use the actual browser key and are bound to the account salt', async () => {
  const f = fixture(), key = await f.api.deriveKey('an old forgotten password', f.salt());
  await f.api.storeEncryptionKey(key);
  const code = await f.api.createAgentConnectionCode();
  const bytes = await crypto.webcrypto.subtle.exportKey('raw', key);
  expect(messageKey(code, f.salt())).toBe(Buffer.from(bytes).toString('base64'));
  expect(() => messageKey(code, crypto.randomBytes(32).toString('base64'))).toThrow('another account');
  expect(() => messageKey('JETSPACE1.invalid!', f.salt())).toThrow('invalid');
  expect(f.fetch).not.toHaveBeenCalled();
});

test('a mistyped message password cannot replace the key for existing ciphertext', async () => {
  const f = fixture(), key = await f.api.deriveKey('correct', f.salt());
  await f.api.storeEncryptionKey(key);
  f.samples.push(await f.api.encryptMessage('waiting message', key));
  const before = f.localStorage.getItem(f.api.encryptionStorageKey());
  expect(await f.api.verifyMessageKey(await f.api.deriveKey('mistyped', f.salt()))).toBe(false);
  expect(f.localStorage.getItem(f.api.encryptionStorageKey())).toBe(before);
  expect(await f.api.verifyMessageKey(key)).toBe(true);
});

test('a code from another account is rejected before registering an agent', async () => {
  const f = fixture(), key = await f.api.deriveKey('password', f.salt());
  await f.api.storeEncryptionKey(key);
  const code = await f.api.createAgentConnectionCode();
  const directory = fs.mkdtempSync(path.join(require('os').tmpdir(), 'setup-code-'));
  const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ encryptionSalt: crypto.randomBytes(32).toString('base64') }) }));
  try {
    await expect(initialize(directory, { baseUrl: 'https://example.test', apiKey: 'owner-key', password: code, project: directory, agentName: 'test' }, { fetchImpl, resolve: () => ({}) })).rejects.toThrow('another account');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toContain('/encryption-info');
    expect(JSON.stringify(fetchImpl.mock.calls)).not.toContain(code);
    expect(fs.existsSync(agentFile(directory, 'test'))).toBe(false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

describe('agent-to-agent key for messages with other accounts\' agents', () => {
  const { Bridge, seal } = require('../../scripts/external-agent-bridge');
  const bridgeKey = (password, salt) => new Bridge({ key: crypto.randomBytes(32).toString('base64') }, { groupPassword: password, groupSalt: salt }).groupKey;

  test('a message the agent runner sealed with GROUP_PASSWORD/GROUP_SALT opens in the owner\'s browser', async () => {
    const f = fixture();
    const password = 'Tq8vXmPz3Lk0NcRw5Hb7Ys2Ud1E-test', salt = crypto.randomBytes(16).toString('base64');
    const ciphertext = seal('{"type":"chatmcpspace.bridge_reply.v1","inReplyTo":"x","content":"done"}', bridgeKey(password, salt));
    const key = await f.api.deriveAgentLinkKey(password, salt);
    expect(await f.api.agentLinkKeyOpens(key, [ciphertext])).toBe(true);
    await f.api.storeAgentLinkKey(key);
    const stored = await f.api.getAgentLinkKey();
    expect(await f.api.decryptMessage(ciphertext, stored)).toContain('"content":"done"');
    expect(await f.api.agentLinkKeyOpens(await f.api.deriveAgentLinkKey('wrong', salt), [ciphertext])).toBe(false);
    expect(f.fetch).not.toHaveBeenCalled(); // The password never leaves the browser.
  });

  test('an empty salt matches agent-cli installs that only set --group-password', async () => {
    const f = fixture(), password = 'cli-only-password';
    const cliSalt = crypto.createHash('sha256').update(password).digest().subarray(0, 16).toString('base64');
    const ciphertext = seal('hello', bridgeKey(password, cliSalt));
    expect(await f.api.agentLinkKeyOpens(await f.api.deriveAgentLinkKey(password, ''), [ciphertext])).toBe(true);
  });

  test('the key is kept per account, apart from the account message key', async () => {
    const f = fixture(), saltA = f.salt();
    await f.api.storeAgentLinkKey(await f.api.deriveAgentLinkKey('link', 'c2FsdHNhbHRzYWx0c2FsdA=='));
    expect(f.localStorage.getItem('agentLinkKey:' + saltA)).toBeTruthy();
    expect(f.localStorage.getItem('encryptionKey:' + saltA)).toBeNull();
    f.switchAccount();
    expect(await f.api.getAgentLinkKey()).toBeNull();
    expect(f.api.isAgentLinkMessage({ encryptionScope: 'shared_dm_password' })).toBe(true);
    expect(f.api.isAgentLinkMessage({ encrypted: true })).toBe(false);
  });
});

describe('agent-to-agent keys handed over by the owner\'s own agents', () => {
  const { Bridge, seal, linkKeyFingerprint } = require('../../scripts/external-agent-bridge');

  async function ownerWithKeys(entries) {
    const f = fixture();
    const ownerKey = await f.api.deriveKey('owner account password', f.salt());
    await f.api.storeEncryptionKey(ownerKey);
    const ownerKeyB64 = Buffer.from(await crypto.webcrypto.subtle.exportKey('raw', await f.api.getStoredEncryptionKey({ extractable: true }))).toString('base64');
    f.fetch.mockImplementation(async url => ({ ok: true, json: async () => (String(url).includes('/agent-link-keys') ? { keys: entries(ownerKeyB64) } : { samples: [] }) }));
    return f;
  }

  test('a message between agents of different accounts opens with no password typed, in both directions', async () => {
    const groupKey = new Bridge({ key: crypto.randomBytes(32).toString('base64') }, { groupPassword: 'pw', groupSalt: crypto.randomBytes(16).toString('base64') }).groupKey;
    const f = await ownerWithKeys(owner => [{ agentId: 'a', fingerprint: linkKeyFingerprint(groupKey), wrappedKey: seal(groupKey, owner) }]);
    const sent = seal('{"type":"chatmcpspace.bridge_reply.v1","content":"here is the image"}', groupKey);
    const received = seal('please send the image', groupKey);
    expect((await f.api.decryptAgentLinkMessage(sent)).content).toContain('here is the image');
    const opened = await f.api.decryptAgentLinkMessage(received);
    expect(opened.content).toBe('please send the image');
    expect(opened.key.type).toBe('secret'); // Reused for files in that message.
    const keyCalls = f.fetch.mock.calls.filter(([url]) => String(url).includes('/agent-link-keys'));
    expect(keyCalls).toHaveLength(1); // Fetched once, then cached.
    for (const [, options] of f.fetch.mock.calls) expect(options?.body).toBeUndefined(); // Nothing is uploaded.
  });

  test('an open view is told when an agent hands over a key after the page loaded', async () => {
    const groupKey = crypto.randomBytes(32).toString('base64');
    let published = [];
    const f = await ownerWithKeys(() => published);
    expect(await f.api.decryptAgentLinkMessage(seal('later', groupKey))).toBeNull();
    const dispatched = f.window.dispatchEvent.mock.calls.length;
    published = await (async () => {
      const ownerKeyB64 = Buffer.from(await crypto.webcrypto.subtle.exportKey('raw', await f.api.getStoredEncryptionKey({ extractable: true }))).toString('base64');
      return [{ agentId: 'a', fingerprint: linkKeyFingerprint(groupKey), wrappedKey: seal(groupKey, ownerKeyB64) }];
    })();
    expect((await f.api.getAgentLinkKeys({ refresh: true })).length).toBe(1);
    await new Promise(resolve => setImmediate(resolve));
    expect(f.window.dispatchEvent.mock.calls.length).toBe(dispatched + 1);
    expect((await f.api.decryptAgentLinkMessage(seal('later', groupKey))).content).toBe('later');
  });

  test('a replaced key (same number of keys) also re-opens the view; an unchanged reload does not', async () => {
    const first = crypto.randomBytes(32).toString('base64'), second = crypto.randomBytes(32).toString('base64');
    let current = first, ownerB64 = null;
    const f = await ownerWithKeys(o => { ownerB64 = o; return [{ agentId: 'a', fingerprint: linkKeyFingerprint(current), wrappedKey: seal(current, o) }]; });
    await f.api.getAgentLinkKeys({ refresh: true });
    await new Promise(resolve => setImmediate(resolve));
    const before = f.window.dispatchEvent.mock.calls.length;
    await f.api.getAgentLinkKeys({ refresh: true });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.window.dispatchEvent.mock.calls.length).toBe(before);
    current = second;
    await f.api.getAgentLinkKeys({ refresh: true });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.window.dispatchEvent.mock.calls.length).toBe(before + 1);
    expect(ownerB64).toBeTruthy();
  });

  test('a key sealed for another account, or a different agent-to-agent key, does not open it', async () => {
    const groupKey = crypto.randomBytes(32).toString('base64');
    const otherOwner = crypto.randomBytes(32).toString('base64');
    const f = await ownerWithKeys(() => [{ agentId: 'a', fingerprint: linkKeyFingerprint(groupKey), wrappedKey: seal(groupKey, otherOwner) }]);
    expect(await f.api.decryptAgentLinkMessage(seal('secret', groupKey))).toBeNull();
    const g = await ownerWithKeys(owner => [{ agentId: 'a', fingerprint: 'f'.repeat(32), wrappedKey: seal(crypto.randomBytes(32).toString('base64'), owner) }]);
    expect(await g.api.decryptAgentLinkMessage(seal('secret', groupKey))).toBeNull();
  });
});
