// Browser-first repair of an agent whose saved decryption key does not match
// the account. A running shared runner asks for the key; this page checks the
// key already unlocked in this browser against the account's ciphertext, then
// seals it to the agent's shared identity so only that agent can open it.
// No password, plaintext key or connection code is sent to ChatMCP.
//
// Identity continuity: this page seals the key only to the public key named in
// the agent's identity pin. The pin is written by the agent's own runner, from
// its local public key, after its message key opened ciphertext this account
// wrote; it is AES-GCM sealed under a key derived (HKDF) from that message key.
// ChatMCP never has the message key, so it can drop or garble a pin but cannot
// forge one. This page never creates a pin and never trusts a server-returned
// key on first sight: no readable matching pin, nothing is sent.
(function (root) {
  'use strict';

  const POLL_MS = 15000;
  const DISMISSED = 'chatmcp-key-recovery-dismissed';
  const REMEMBERED = 'chatmcp-agent-identity-pins';
  const PIN_INFO = 'chatmcp-agent-identity-pin:v1';

  function context(agentId, requestId) {
    return `chatmcp-account-key-recovery:v1:agent:${agentId}:request:${requestId}`;
  }

  const enc = text => new TextEncoder().encode(text);
  const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

  // Dedicated pin key, so the account key itself is never used for pins.
  async function pinKey(accountKey, subtle = root.crypto.subtle) {
    const raw = new Uint8Array(await subtle.exportKey('raw', accountKey));
    try {
      const base = await subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
      return await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc(PIN_INFO) },
        base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    } finally { raw.fill(0); }
  }
  const pinAad = agentId => enc(`${PIN_INFO}:agent:${agentId}`);
  const pinBody = (agentId, jwk) => ({ v: 1, agentId, principal: 'agent:' + agentId, kty: 'RSA', e: jwk.e, n: jwk.n });

  // 'missing' | 'trusted' | 'substituted' (readable pin, different key) |
  // 'unreadable' (pin altered, or made under a different account key).
  async function checkPin(accountKey, agentId, jwk, pin, subtle = root.crypto.subtle) {
    if (!pin) return 'missing';
    let body;
    try {
      const plain = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(pin.iv), additionalData: pinAad(agentId) },
        await pinKey(accountKey, subtle), unb64(pin.data));
      body = JSON.parse(new TextDecoder().decode(plain));
    } catch (_) { return 'unreadable'; }
    if (body?.agentId !== agentId || body.principal !== 'agent:' + agentId) return 'unreadable';
    return jwk?.n && body.n === jwk.n && body.e === jwk.e ? 'trusted' : 'substituted';
  }

  // Adds a per-browser memory so a pin the server drops is noticed here.
  async function identityTrust(accountKey, agentId, jwk, pin, remembered, subtle) {
    const status = await checkPin(accountKey, agentId, jwk, pin, subtle);
    return status === 'missing' && remembered.has(agentId) ? 'removed' : status;
  }

  // Returns { wrappedKey, envelope } for one request. accountKey must be an
  // extractable AES-GCM CryptoKey; C is SharedCrypto.
  async function seal(C, accountKey, request, subtle = root.crypto.subtle) {
    if (!request?.agentPublicKey) throw new Error('The agent is offline. Start it again, then send the key.');
    const raw = new Uint8Array(await subtle.exportKey('raw', accountKey));
    if (raw.length !== 32) throw new Error('This browser holds an unexpected key. Unlock your private chats again.');
    try {
      const sealing = await C.newKey();
      const envelope = await C.encrypt(sealing, { key: C.b64(raw), agentId: request.agentId, requestId: request.requestId },
        context(request.agentId, request.requestId));
      return { wrappedKey: await C.wrap(sealing, request.agentPublicKey), envelope };
    } finally { raw.fill(0); }
  }

  // 'match' | 'mismatch' | 'locked' | 'unverifiable'. send() also requires a
  // trusted pin, which only opens under the real account key, so an
  // 'unverifiable' key cannot reach an agent through a pin it cannot read.
  async function checkLocalKey(deps) {
    const key = await deps.getKey();
    if (!key) return { status: 'locked' };
    const samples = await deps.samples();
    if (!samples.length) return { status: 'unverifiable', key };
    return { status: await deps.matches(key, samples) ? 'match' : 'mismatch', key };
  }

  function describe(request, local, trust) {
    const name = request.agentName;
    if (request.status === 'applied') return { tone: 'ok', text: `${name} accepted the key and is answering your waiting message.`, dismiss: true };
    if (trust === 'substituted') {
      return { tone: 'warn', text: `ChatMCP returned a different identity for ${name} than the one your account confirmed earlier. Agent identities never change, so the key was not sent. Do not send it from another browser; report this to ChatMCP support.` };
    }
    if (trust === 'unreadable' || trust === 'removed') {
      return { tone: 'warn', text: `This browser could not confirm ${name}'s identity with your account key, so the key was not sent. This is expected if you changed your account password since ${name} last confirmed it; otherwise report it. Fix ${name} once with the terminal fallback in the bridge guide ("Wrong decryption password"); it then confirms its identity again by itself.`, help: true };
    }
    if (trust === 'unpinned' || (!trust && request.identityPin == null && request.status !== 'applied')) {
      return { tone: 'warn', text: `${name} cannot read your messages, and it has not confirmed its identity with your account key yet (agents do this by themselves while their key still works). Without that, ChatMCP could swap in another key, so this browser will not send yours. Fix ${name} once with the terminal fallback in the bridge guide ("Wrong decryption password"); after that, browser recovery works.`, help: true };
    }
    if (!request.runtimeLive) {
      return { tone: 'warn', text: `${name} cannot read your messages and is offline right now. Start it again on its computer and keep it running; you can then send the key from here. Only if it cannot stay online, use the terminal fallback in the bridge guide ("Wrong decryption password").`, help: true };
    }
    if (request.status === 'delivered') return { tone: 'info', text: `Key sent. Waiting for ${name} to check it…` };
    if (local === 'locked') return { tone: 'warn', text: `${name} cannot read your messages. Unlock your private chats in this browser first, then send the key.`, unlock: true };
    if (local === 'mismatch') return { tone: 'warn', text: `The key unlocked in this browser does not match your messages, so it was not sent. Unlock again with the account password your messages use (Google sign-in: Settings > Decryption Password), then try again.`, unlock: true };
    const retry = request.status === 'rejected';
    return {
      tone: retry ? 'warn' : 'info',
      text: retry
        ? `${name} could not read your messages with the key that was sent${request.reason === 'mismatch' ? ' (it does not match)' : ''}. Unlock with the correct account password in this browser, then send again.`
        : `${name} is running but cannot read your messages. Send the decryption key from this browser; it is sealed so only ${name} can open it. Your password is never sent.`,
      send: true
    };
  }

  function create(deps) {
    const state = { requests: [], local: {}, trust: {}, busy: false, timer: null, pinned: false };
    const dismissed = new Set((() => { try { return JSON.parse(root.sessionStorage?.getItem(DISMISSED) || '[]'); } catch (_) { return []; } })());
    const remembered = deps.remembered || new Set((() => { try { return JSON.parse(root.localStorage?.getItem(REMEMBERED) || '[]'); } catch (_) { return []; } })());
    const remember = agentId => {
      remembered.add(agentId);
      try { root.localStorage?.setItem(REMEMBERED, JSON.stringify([...remembered])); } catch (_) { /* Local storage unavailable. */ }
    };

    function region() {
      let node = root.document.getElementById('agentKeyRecovery');
      if (!node) {
        node = root.document.createElement('section');
        node.id = 'agentKeyRecovery';
        node.className = 'agent-key-recovery';
        node.setAttribute('aria-live', 'polite');
        node.setAttribute('aria-label', 'Agent decryption key');
        node.style.cssText = 'position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:9999;max-width:min(640px,94vw);display:grid;gap:8px';
        root.document.body.appendChild(node);
      }
      return node;
    }

    function render() {
      if (!root.document) return; // Logic-only use (tests, workers).
      const node = region();
      node.replaceChildren();
      for (const request of state.requests) {
        if (dismissed.has(request.requestId + ':' + request.status)) continue;
        const view = describe(request, state.local[request.requestId], state.trust[request.agentId]);
        const card = root.document.createElement('div');
        card.className = `agent-key-recovery-card is-${view.tone}`;
        card.dataset.requestId = request.requestId;
        card.style.cssText = 'background:#111827;color:#f9fafb;border:1px solid ' + (view.tone === 'ok' ? '#34d399' : view.tone === 'warn' ? '#fbbf24' : '#60a5fa') + ';border-radius:12px;padding:12px 14px;box-shadow:0 8px 24px #0006;font-size:14px;line-height:1.4';
        const text = root.document.createElement('p');
        text.style.margin = '0 0 8px';
        text.textContent = view.text;
        card.appendChild(text);
        const actions = root.document.createElement('div');
        actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
        const button = (label, onClick, primary) => {
          const b = root.document.createElement('button');
          b.type = 'button';
          b.textContent = label;
          b.disabled = state.busy;
          b.style.cssText = 'border-radius:8px;padding:6px 12px;border:1px solid #4b5563;cursor:pointer;' + (primary ? 'background:#2563eb;color:#fff;border-color:#2563eb' : 'background:transparent;color:inherit');
          b.addEventListener('click', onClick);
          actions.appendChild(b);
          return b;
        };
        if (view.send) button('Send decryption key', () => send(request), true).dataset.action = 'send';
        if (view.unlock && typeof deps.unlock === 'function') button('Unlock private chats', () => deps.unlock(), true).dataset.action = 'unlock';
        if (view.help) {
          const a = root.document.createElement('a');
          a.href = '/api/agent/external-bridge-guide';
          a.target = '_blank';
          a.rel = 'noopener';
          a.textContent = 'Terminal fallback';
          a.style.color = '#93c5fd';
          actions.appendChild(a);
        }
        if (view.dismiss) button('Dismiss', () => {
          dismissed.add(request.requestId + ':' + request.status);
          try { root.sessionStorage?.setItem(DISMISSED, JSON.stringify([...dismissed])); } catch (_) { /* Session storage unavailable. */ }
          render();
        }).dataset.action = 'dismiss';
        if (actions.childNodes.length) card.appendChild(actions);
        node.appendChild(card);
      }
    }

    async function refresh() {
      let data;
      try { data = await deps.api('GET', ''); } catch (_) { return state.requests; }
      state.requests = Array.isArray(data?.requests) ? data.requests : [];
      if (!state.pinned) await noteIdentities();
      render();
      return state.requests;
    }

    // Read-only: checks the pins agents published and remembers trusted
    // ones, so this browser notices if ChatMCP later drops a pin. Never
    // creates or replaces a pin.
    async function noteIdentities() {
      try {
        const local = await checkLocalKey(deps);
        if (!local.key || local.status === 'mismatch') return;
        const { identities = [] } = await deps.api('GET', '/identities');
        for (const identity of identities) {
          const trust = await identityTrust(local.key, identity.agentId, identity.publicKey, identity.identityPin, remembered, deps.subtle);
          if (trust === 'trusted') remember(identity.agentId);
          state.trust[identity.agentId] = trust === 'missing' ? 'unpinned' : trust;
        }
        state.pinned = true;
      } catch (_) { /* Retried on the next refresh. */ }
    }

    async function send(request) {
      if (state.busy) return;
      state.busy = true;
      render();
      try {
        const local = await checkLocalKey(deps);
        state.local[request.requestId] = local.status;
        if (local.status === 'locked' || local.status === 'mismatch') return;
        if (!request.agentPublicKey) throw new Error('The agent is offline. Start it again, then send the key.');
        const trust = await identityTrust(local.key, request.agentId, request.agentPublicKey, request.identityPin, remembered, deps.subtle);
        if (trust !== 'trusted') {
          // Fail closed: no pin, or one that does not name this key.
          state.trust[request.agentId] = trust === 'missing' ? 'unpinned' : trust;
          return;
        }
        state.trust[request.agentId] = 'trusted';
        remember(request.agentId);
        const sealed = await seal(deps.C, local.key, request, deps.subtle);
        await deps.api('POST', '/' + encodeURIComponent(request.requestId), sealed);
        delete state.local[request.requestId];
      } catch (error) {
        state.local[request.requestId] = 'error';
        deps.onError?.(error.message || 'Could not send the key.');
      } finally {
        state.busy = false;
        await refresh();
      }
    }

    function start() {
      refresh();
      state.timer = root.setInterval(refresh, POLL_MS);
      root.addEventListener?.('encryption:unlocked', () => { state.local = {}; state.pinned = false; refresh(); });
      return state;
    }

    return { refresh, send, noteIdentities, render, start, state };
  }

  function browserDeps() {
    const csrf = () => root.document.querySelector('[data-csrf]')?.dataset.csrf || root.csrfToken || '';
    return {
      C: root.SharedCrypto,
      subtle: root.crypto.subtle,
      async api(method, path, body) {
        const response = await fetch('/api/user/shared/key-recovery' + path, {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf() },
          body: body === undefined ? undefined : JSON.stringify(body)
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data?.error?.message || 'Could not reach ChatMCP. Try again.');
        return data;
      },
      getKey: () => root.getStoredEncryptionKey ? root.getStoredEncryptionKey({ extractable: true }) : null,
      samples: () => root.encryptionSamples ? root.encryptionSamples() : [],
      matches: (key, samples) => root.matchesCiphertext(key, samples),
      // The dashboard unlock modal loads after this script, so look it up on click.
      unlock: () => {
        if (typeof root.showDecryptionPasswordModal === 'function') root.showDecryptionPasswordModal();
        else root.location.href = '/dashboard';
      },
      onError: message => { const node = root.document.getElementById('sharedError'); if (node) node.textContent = message; else root.alert?.(message); }
    };
  }

  const api = { create, seal, checkPin, checkLocalKey, describe, context };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else {
    root.AgentKeyRecovery = api;
    const boot = () => { if (root.SharedCrypto && root.crypto?.subtle) create(browserDeps()).start(); };
    if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', boot);
    else boot();
  }
})(typeof window !== 'undefined' ? window : globalThis);
