const { webcrypto } = require('crypto');
global.crypto = webcrypto;
const C = require('../../public/js/shared-crypto');

function memoryStore() {
  const values = new Map();
  return {
    get: async key => values.get(key) || null,
    put: async (key, value) => values.set(key, value),
    values
  };
}

test('browser sharing identity key persists per account and is non-exportable', async () => {
  const store = memoryStore();
  const principal = 'user:11111111-1111-4111-8111-111111111111';
  const first = await C.deviceKey(principal, { store });
  const envelope = await C.encrypt(first, { marker: 'shared identity only' }, principal);
  const second = await C.deviceKey(principal, { store });
  await expect(C.decrypt(second, envelope, principal)).resolves.toEqual({ marker: 'shared identity only' });
  expect(first.extractable).toBe(false);
  expect(store.values.size).toBe(1);
});

test('browser sharing identity keys are scoped by account and can be checked without creating one', async () => {
  const store = memoryStore();
  await expect(C.deviceKey('user:alice', { store, create: false })).resolves.toBeNull();
  const alice = await C.deviceKey('user:alice', { store });
  const bob = await C.deviceKey('user:bob', { store });
  const envelope = await C.encrypt(alice, { marker: 'alice' }, 'user:alice');
  await expect(C.decrypt(bob, envelope, 'user:alice')).rejects.toThrow();
  expect(store.values.size).toBe(2);
});
