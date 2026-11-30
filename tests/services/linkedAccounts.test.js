const {
  MAX_SIGNED_IN_ACCOUNTS,
  activateAccount,
  switchToLinkedAccount,
  forgetLinkedAccount,
  listSwitchableAccounts
} = require('../../src/services/linkedAccounts');

const A = { userId: 'user-a', email: 'a@example.com' };
const B = { userId: 'user-b', email: 'b@example.com' };
const C = { userId: 'user-c', email: 'c@example.com' };

describe('linkedAccounts', () => {
  test('allows two signed-in accounts in total', () => {
    expect(MAX_SIGNED_IN_ACCOUNTS).toBe(2);
  });

  test('first login creates an active account with no linked accounts', () => {
    const session = {};
    activateAccount(session, A);
    expect(session.userId).toBe('user-a');
    expect(session.email).toBe('a@example.com');
    expect(session.linkedAccounts).toEqual([]);
  });

  test('logging in as a second account keeps the first one linked', () => {
    const session = {};
    activateAccount(session, A);
    session.isGoogleAuth = true;
    activateAccount(session, B);

    expect(session.userId).toBe('user-b');
    expect(session.linkedAccounts).toEqual([{ userId: 'user-a', email: 'a@example.com', isGoogleAuth: true }]);
  });

  test('a third login drops the oldest linked account', () => {
    const session = {};
    activateAccount(session, A);
    activateAccount(session, B);
    activateAccount(session, C);

    expect(session.userId).toBe('user-c');
    expect(session.linkedAccounts.map((entry) => entry.userId)).toEqual(['user-b']);
  });

  test('re-login to the same account does not duplicate it', () => {
    const session = {};
    activateAccount(session, A);
    activateAccount(session, B);
    activateAccount(session, B);

    expect(session.linkedAccounts.map((entry) => entry.userId)).toEqual(['user-a']);
  });

  test('switching back to a linked account needs no new login', () => {
    const session = { emailVerified: true };
    activateAccount(session, A);
    activateAccount(session, B);

    switchToLinkedAccount(session, { userId: 'user-a' }, { emailVerified: true });

    expect(session.userId).toBe('user-a');
    expect(session.email).toBe('a@example.com');
    expect(session.linkedAccounts.map((entry) => entry.userId)).toEqual(['user-b']);
  });

  test('switching rejects an account that was never linked in this session', () => {
    const session = {};
    activateAccount(session, A);

    expect(() => switchToLinkedAccount(session, { userId: 'user-x' }, { emailVerified: true }))
      .toThrow('Account is not linked to this session');
    expect(session.userId).toBe('user-a');
  });

  test('switching clears per-account state and rotates the CSRF token', () => {
    const session = {
      csrfToken: 'old-token',
      csrfTokenIssuedAt: 1,
      pendingMfa: { userId: 'user-x' },
      pendingMfaSetup: { secret: 'x' },
      pendingSharingInvitationId: 'invite-1',
      mcpGatewayCsrf: 'gw'
    };
    activateAccount(session, A);
    activateAccount(session, B);
    session.pendingMfa = { userId: 'user-x' };

    switchToLinkedAccount(session, { userId: 'user-a' }, { emailVerified: true });

    expect(session.pendingMfa).toBeUndefined();
    expect(session.pendingMfaSetup).toBeUndefined();
    expect(session.pendingSharingInvitationId).toBeUndefined();
    expect(session.mcpGatewayCsrf).toBeUndefined();
    expect(session.csrfToken).toBeUndefined();
    expect(session.csrfTokenIssuedAt).toBeUndefined();
  });

  test('switching sets email verification from the database value, not the old session', () => {
    const session = { emailVerified: true };
    activateAccount(session, A);
    activateAccount(session, B);

    switchToLinkedAccount(session, { userId: 'user-a' }, { emailVerified: false });
    expect(session.emailVerified).toBe(false);
  });

  test('switching restores the isGoogleAuth flag stored for that account', () => {
    const session = {};
    activateAccount(session, A);
    session.isGoogleAuth = true;
    activateAccount(session, B);
    session.isGoogleAuth = false;

    switchToLinkedAccount(session, { userId: 'user-a' }, { emailVerified: true });
    expect(session.isGoogleAuth).toBe(true);
  });

  test('forgetLinkedAccount removes a deleted account from the list', () => {
    const session = {};
    activateAccount(session, A);
    activateAccount(session, B);
    forgetLinkedAccount(session, 'user-a');
    expect(session.linkedAccounts).toEqual([]);
  });

  test('listSwitchableAccounts exposes only userId and email, and nothing when signed out', () => {
    expect(listSwitchableAccounts({})).toEqual([]);

    const session = {};
    activateAccount(session, A);
    session.isGoogleAuth = true;
    activateAccount(session, B);
    expect(listSwitchableAccounts(session)).toEqual([{ userId: 'user-a', email: 'a@example.com' }]);
  });

  test('ignores malformed entries in the stored list', () => {
    const session = { userId: 'user-b', email: 'b@example.com', linkedAccounts: [null, { userId: 1 }, A] };
    expect(listSwitchableAccounts(session)).toEqual([{ userId: 'user-a', email: 'a@example.com' }]);
  });
});
