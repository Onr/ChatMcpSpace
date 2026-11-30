/* global GuestCrypto, GuestWorkspace */
'use strict';

(function (root) {
  const form = document.getElementById('guestUnlockForm');
  const panel = document.getElementById('guestUnlockPanel');
  const workspacePanel = document.getElementById('guestWorkspace');
  const status = document.getElementById('guestStatus');
  if (!form || !panel || !workspacePanel) return;

  let activeSession = null;
  let ended = false;
  let linkPreview = null;
  const accountPanel = document.getElementById('guestAccountRequest');

  function cookie(name) {
    const part = document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith(name + '='));
    return part ? decodeURIComponent(part.slice(name.length + 1)) : '';
  }

  function clearGuestCache(shareId, guestId) {
    if (!shareId || !guestId) return;
    const prefix = `guest-outbox:${shareId}:${guestId}:`;
    try {
      for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
        const key = sessionStorage.key(index);
        if (key && key.startsWith(prefix)) sessionStorage.removeItem(key);
      }
    } catch (_) {
      // The workspace is still hidden and the durable private key is removed below.
    }
  }

  // #<linkSecret> (owner approves each person) or #<linkSecret>.<keySecret>
  // (joins by itself; keySecret never leaves this browser).
  function invite() {
    const match = /^#?([A-Za-z0-9_-]{43})(?:\.([A-Za-z0-9_-]{43}))?$/.exec(root.location.hash || '');
    return match ? { linkSecret: match[1], keySecret: match[2] || null } : null;
  }
  const keyStorageName = shareId => `guest-link-key:${shareId}`;
  function rememberKeySecret(shareId, keySecret) {
    try { if (keySecret) sessionStorage.setItem(keyStorageName(shareId), keySecret); } catch (_) { /* Joining still works this visit. */ }
  }
  function storedKeySecret(shareId) {
    try { return sessionStorage.getItem(keyStorageName(shareId)); } catch (_) { return null; }
  }
  // Open the link's sealed keys and join every room it covers. Returns the
  // refreshed workspace, or the given one when nothing changed.
  async function joinWithLink(shareId, keySecret, workspace, identity) {
    if (!keySecret || !root.GuestLinkKeys || !workspace?.rooms?.some(room => room.status !== 'active')) return workspace;
    try {
      const result = await root.GuestLinkKeys.joinRooms({ keySecret, shareId, rooms: workspace.rooms, publicKey: identity.publicKey, request });
      if (result.waiting) status.textContent = 'Almost there. The owner needs to open this chat once before you can read it. Reload this page a little later.';
      return result.joined ? await request('/workspace') : workspace;
    } catch (error) {
      status.textContent = `Could not open this chat with the link: ${error.message}`;
      return workspace;
    }
  }

  function updateJoinAvailability() {
    const button = form.querySelector('button[type="submit"]');
    const hasInvite = Boolean(invite());
    if (button) button.disabled = !hasInvite;
    if (!hasInvite && !activeSession && !status.textContent.includes('original invitation link')) {
      status.textContent = `${status.textContent ? status.textContent + ' ' : ''}Open the original invitation link to join again.`;
    }
  }

  async function request(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = { ...(options.headers || {}) };
    if (activeSession?.csrfToken && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) headers['x-guest-csrf'] = activeSession.csrfToken;
    const requestOptions = { ...options, method, credentials: 'same-origin', headers };
    if (requestOptions.body && typeof requestOptions.body !== 'string') {
      headers['Content-Type'] = 'application/json';
      requestOptions.body = JSON.stringify(requestOptions.body);
    }
    const response = await fetch('/api/guest' + path, requestOptions);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data?.error?.message || 'Guest session unavailable'), { status: response.status });
    return data;
  }

  async function startSession(session, workspace, identity) {
    activeSession = session;
    ended = false;
    panel.hidden = true;
    workspacePanel.hidden = false;
    document.getElementById('guestLogout').hidden = false;
    status.textContent = '';
    if (root.GuestWorkspace?.start) {
      await root.GuestWorkspace.start({
        csrfToken: session.csrfToken,
        workspace,
        identity,
        onSessionEnded: endSession
      });
    }
  }

  async function establish(responseData) {
    const identity = await root.GuestCrypto.ensureIdentity(responseData.share.shareId, responseData.guest.guestId);
    activeSession = { csrfToken: responseData.csrfToken, share: responseData.share, guestId: responseData.guest.guestId };
    const identityResponse = await request('/identity', {
      method: 'PUT',
      body: { publicKey: identity.publicKey }
    });
    if (!identityResponse) throw new Error('Encrypted guest identity could not be registered');
    const keySecret = invite()?.keySecret || null;
    rememberKeySecret(responseData.share.shareId, keySecret);
    const workspace = await joinWithLink(responseData.share.shareId, keySecret, await request('/workspace'), identity);
    root.history.replaceState(null, '', root.location.pathname + root.location.search);
    await startSession(activeSession, workspace, identity);
  }

  async function endSession(message = 'You’re signed out. Open the original invitation link to join again.') {
    if (ended) return;
    ended = true;
    const session = activeSession;
    try { await root.GuestWorkspace?.stop?.(); } catch (_) { /* Continue clearing guest credentials. */ }
    clearGuestCache(session?.share?.shareId, session?.guestId);
    try {
      if (session?.share?.shareId && session?.guestId) await root.GuestCrypto.removeIdentity(session.share.shareId, session.guestId);
    } catch (_) {
      // The visible workspace is still hidden; the key store will be retried on the next revocation path.
    }
    panel.hidden = false;
    workspacePanel.hidden = true;
    document.getElementById('guestLogout').hidden = true;
    const nextStep = /expired|revoked|disabled|unavailable/i.test(message)
      ? 'Ask the owner for a new guest link.'
      : 'Open the original invitation link to join again.';
    status.textContent = `${message} ${nextStep}`;
    activeSession = null;
    updateJoinAvailability();
  }

  async function logout() {
    const session = activeSession;
    try {
      await request('/logout', { method: 'POST', body: {} });
    } catch (error) {
      if (error.status !== 401 && error.status !== 404) status.textContent = error.message;
    }
    if (session?.share?.shareId && session?.guestId) await root.GuestCrypto.removeIdentity(session.share.shareId, session.guestId).catch(() => {});
    clearGuestCache(session?.share?.shareId, session?.guestId);
    await root.GuestWorkspace?.stop?.();
    panel.hidden = false;
    workspacePanel.hidden = true;
    document.getElementById('guestLogout').hidden = true;
    form.reset();
    status.textContent = 'Logged out. Your guest key was removed from this browser. Open the original invitation link to join again.';
    activeSession = null;
    ended = false;
    updateJoinAvailability();
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const linkSecret = invite()?.linkSecret;
    if (!linkSecret) {
      status.textContent = 'This guest link is missing or invalid.';
      return;
    }
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    status.textContent = linkPreview?.accessMode === 'request' ? 'Sending your request…' : 'Unlocking…';
    try {
      const response = await request('/unlock', {
        method: 'POST',
        body: {
          linkSecret,
          displayName: form.elements.displayName.value,
          password: form.elements.password.value,
          ...(linkPreview?.accessMode === 'request' && form.elements.note?.value.trim() ? { note: form.elements.note.value } : {})
        }
      });
      activeSession = {
        csrfToken: response.csrfToken,
        share: response.share,
        guestId: response.guest.guestId
      };
      status.textContent = 'Preparing encrypted access…';
      await establish(response);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });

  document.getElementById('guestLogout').addEventListener('click', logout);

  // Signed-in visitors ask with their account; the owner approves in the Share panel.
  document.getElementById('guestAccountRequestButton')?.addEventListener('click', async event => {
    const button = event.currentTarget;
    const linkSecret = invite()?.linkSecret;
    if (!linkSecret) {
      status.textContent = 'This guest link is missing or invalid.';
      return;
    }
    button.disabled = true;
    status.textContent = 'Sending your request…';
    try {
      const response = await fetch('/api/user/shared/link-requests', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': accountPanel.dataset.csrfToken || '' },
        body: JSON.stringify({
          linkSecret,
          password: form.elements.password.value || undefined,
          note: form.elements.note?.value.trim() || undefined
        })
      });
      const result = await response.json().catch(() => ({}));
      if (response.status === 409 && /set up encrypted sharing/.test(result.error?.message || '')) {
        // The dashboard can create the account's sharing identity, then sends the request.
        status.textContent = 'Your account needs encrypted sharing set up first. Opening your dashboard to finish the request…';
        root.location.assign('/dashboard#request-access=' + linkSecret);
        return;
      }
      if (!response.ok) throw new Error(result.error?.message || 'Your request could not be sent.');
      const owner = linkPreview?.ownerDisplayName || 'The owner';
      status.textContent = result.state === 'member'
        ? 'You already have access. Open your dashboard to continue.'
        : `Request sent. ${owner} will see it in their Share panel. Once approved, the chat appears in your dashboard.`;
      const link = document.createElement('a');
      link.href = '/dashboard';
      link.textContent = ' Open dashboard';
      status.append(link);
    } catch (error) {
      status.textContent = error.message;
      button.disabled = false;
    }
  });

  (async () => {
    updateJoinAvailability();
    if (root.location.hash) {
      const linkSecret = invite()?.linkSecret;
      if (!linkSecret) return;
      try {
        const response = await fetch('/api/guest/preview', {
          method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ linkSecret })
        });
        const preview = await response.json().catch(() => ({}));
        if (!response.ok) {
          status.textContent = 'This invitation has expired or was disabled. Ask the person who shared it for a new guest link.';
          const join = form.querySelector('button[type="submit"]');
          if (join) join.disabled = true;
          return;
        }
        const agentName = preview.agents?.[0]?.agentName || 'shared agent chat';
        const ownerName = preview.ownerDisplayName || 'Someone';
        const eyebrow = panel.querySelector('.guest-eyebrow');
        const title = document.getElementById('guestUnlockTitle');
        const description = panel.querySelector('form')?.previousElementSibling;
        linkPreview = preview;
        const asking = preview.accessMode === 'request';
        if (eyebrow) eyebrow.textContent = asking ? 'Access needs approval' : `${ownerName} invited you`;
        if (title) title.textContent = asking ? `Ask ${ownerName} for access` : `Join ${agentName}`;
        if (description) description.textContent = asking
          ? `${ownerName} decides who can chat with ${agentName}. Send a request; you can start once they approve. The owner can read messages in this chat.`
          : (invite()?.keySecret && !preview.requiresCode
            ? 'Type your name and start chatting. No account needed. The owner can read messages in this chat.'
            : 'You can read this conversation and shared files, message the agent, and talk with other participants. The owner can read messages in this chat.');
        form.querySelectorAll('[data-request-only]').forEach(node => { node.hidden = !asking; });
        const joinLabel = form.querySelector('[data-join-label]');
        if (joinLabel) joinLabel.textContent = asking ? 'Send request' : 'Join chat';
        if (accountPanel) accountPanel.hidden = !preview.accountRequests;
        const passwordField = document.getElementById('guestPassword');
        const passwordLabel = form.querySelector('label[for="guestPassword"]');
        if (passwordField) { passwordField.hidden = !preview.requiresCode; passwordField.required = Boolean(preview.requiresCode); }
        if (passwordLabel) passwordLabel.hidden = !preview.requiresCode;
        status.textContent = preview.requiresCode ? `Enter the password ${ownerName} gave you.` : '';
      } catch (_) {
        status.textContent = 'Invitation details could not load. You can still try joining this chat.';
      }
      return;
    }
    try {
      const session = await request('/session');
      const workspace = await request('/workspace');
      const identity = await root.GuestCrypto.ensureIdentity(session.share.shareId, session.guest.guestId);
      activeSession = { csrfToken: cookie('guest_csrf'), share: session.share, guestId: session.guest.guestId };
      const joined = await joinWithLink(session.share.shareId, storedKeySecret(session.share.shareId), workspace, identity);
      await startSession(activeSession, joined, identity);
    } catch (_) {
      // No active guest session is the normal state on a fresh visit.
    }
  })();
})(window);
