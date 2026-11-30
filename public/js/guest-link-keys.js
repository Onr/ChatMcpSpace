/* Guest links that work without the owner online.
 *
 * A link looks like /guest#<linkSecret>.<keySecret>. The browser sends only
 * linkSecret to the server (it is hashed there). keySecret never leaves the
 * browser: the owner's browser uses it to seal each conversation key version,
 * and a guest's browser uses it to open them and re-wrap them to its own key.
 * Older links without a keySecret keep the owner-approval flow.
 */
(function (root) {
  'use strict';
  const C = () => root.SharedCrypto;
  const FRAGMENT = /^#?([A-Za-z0-9_-]{43})(?:\.([A-Za-z0-9_-]{43}))?$/;

  function b64url(bytes) {
    return C().b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function fromB64url(text) {
    const base = text.replace(/-/g, '+').replace(/_/g, '/');
    return C().bytes(base + '='.repeat((4 - base.length % 4) % 4));
  }
  function parseFragment(hash) {
    const match = FRAGMENT.exec(String(hash || ''));
    return match ? { linkSecret: match[1], keySecret: match[2] || null } : null;
  }
  function newKeySecret() {
    return b64url(root.crypto.getRandomValues(new Uint8Array(32)));
  }
  function linkUrl(origin, linkSecret, keySecret) {
    return `${origin}/guest#${linkSecret}${keySecret ? '.' + keySecret : ''}`;
  }
  async function linkKey(keySecret) {
    return root.crypto.subtle.importKey('raw', fromB64url(keySecret), 'AES-GCM', false, ['encrypt', 'decrypt']);
  }
  const sealContext = (shareId, roomId, version) => `guest-link-key:${shareId}:${roomId}:${Number(version)}`;
  const vaultContext = shareId => `guest-link-vault:${shareId}`;

  async function sealRoomKeys(keySecret, shareId, roomId, keys, skip = []) {
    const wrapping = await linkKey(keySecret);
    const sealed = [];
    for (const [version, key] of keys) {
      if (skip.includes(Number(version))) continue;
      const raw = await root.crypto.subtle.exportKey('raw', key);
      sealed.push({ keyVersion: Number(version), sealedKey: await C().encrypt(wrapping, { k: C().b64(raw) }, sealContext(shareId, roomId, version)) });
    }
    return sealed;
  }
  async function openRoomKey(keySecret, shareId, roomId, version, sealedKey) {
    const value = await C().decrypt(await linkKey(keySecret), sealedKey, sealContext(shareId, roomId, version));
    return C().aes(value.k);
  }
  async function sealVault(accountKey, shareId, url) {
    return C().encrypt(accountKey, { url }, vaultContext(shareId));
  }
  async function openVault(accountKey, shareId, vault) {
    return (await C().decrypt(accountKey, vault, vaultContext(shareId))).url;
  }

  // The owner's account key, or (for browser-only sharing identities) the
  // non-exportable key this browser keeps for the signed-in user. A link saved
  // with a browser key can only be shown again in that same browser.
  async function ownerAccountKey() {
    const accountKey = await root.E2EEncryption?.getStoredEncryptionKey?.() || await root.getStoredEncryptionKey?.() ||
      root.DashboardHelpers?.getEncryptionKey?.();
    if (accountKey) return accountKey;
    const userId = root.document?.getElementById('dashboardRoot')?.dataset.userId;
    if (!userId || typeof C()?.deviceKey !== 'function') return null;
    try { return await C().deviceKey(`user:${userId}`, { create: false }); } catch (_) { return null; }
  }

  // Owner: make sure every key version of a room is sealed for its link.
  // Runs after a key rotation so people can keep joining while the owner is away.
  async function resealForRoom(conversationId, keys, { fetchJson, accountKey } = {}) {
    const key = accountKey || await ownerAccountKey();
    if (!key || !fetchJson || !keys?.size) return null;
    const shares = await fetchJson('/api/user/shared/guest-shares');
    const share = (shares || []).find(item => !item.revoked_at && item.room_mode === 'common' && item.auto_admit && item.link_vault &&
      item.agents?.some(agent => agent.room_id === conversationId && !agent.removed_at));
    if (!share) return null;
    const parsed = parseFragment(new URL(await openVault(key, share.shareId, share.link_vault)).hash);
    if (!parsed?.keySecret) return null;
    const sealed = await sealRoomKeys(parsed.keySecret, share.shareId, conversationId, keys);
    return fetchJson('/api/user/shared/guest-shares/' + encodeURIComponent(share.shareId) + '/link-keys', {
      method: 'PUT', body: { conversationId, keys: sealed }
    });
  }

  // Guest: join every room the link can open by itself. Returns how many joined.
  async function joinRooms({ keySecret, shareId, rooms, publicKey, request }) {
    let joined = 0;
    let waiting = 0;
    for (const room of rooms || []) {
      if (!room.roomId || room.status === 'active') continue;
      const info = await request('/rooms/' + encodeURIComponent(room.roomId) + '/link-keys');
      if (!info.autoAdmit) continue;
      const sealed = new Map((info.sealedKeys || []).map(entry => [Number(entry.keyVersion), entry.sealedKey]));
      if (info.rotationRequired || !info.requiredVersions.every(version => sealed.has(Number(version)))) { waiting += 1; continue; }
      const envelopes = [];
      for (const version of info.requiredVersions) {
        const roomKey = await openRoomKey(keySecret, shareId, room.roomId, version, sealed.get(Number(version)));
        envelopes.push({ keyVersion: Number(version), wrappedKey: await C().wrap(roomKey, publicKey) });
      }
      await request('/rooms/' + encodeURIComponent(room.roomId) + '/join', { method: 'POST', body: { envelopes } });
      joined += 1;
    }
    return { joined, waiting };
  }

  root.GuestLinkKeys = { parseFragment, newKeySecret, linkUrl, sealRoomKeys, openRoomKey, sealVault, openVault, ownerAccountKey, resealForRoom, joinRooms };
  if (typeof module !== 'undefined') module.exports = root.GuestLinkKeys;
})(typeof window !== 'undefined' ? window : globalThis);
