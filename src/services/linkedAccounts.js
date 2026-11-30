/**
 * Accounts signed in during this browser session.
 *
 * The active account stays in session.userId / session.email as before. Other
 * accounts that already passed password and 2FA in this session are kept in
 * session.linkedAccounts as { userId, email, isGoogleAuth }, so switching back
 * does not need the 2FA code again. Logout destroys the whole session, which
 * removes every linked account.
 */

const MAX_SIGNED_IN_ACCOUNTS = 2;
const MAX_LINKED_ACCOUNTS = MAX_SIGNED_IN_ACCOUNTS - 1;

// Per-account state that must not carry over to another account on switch.
const PER_ACCOUNT_SESSION_KEYS = [
  'pendingMfa',
  'pendingMfaSetup',
  'pendingVerificationEmail',
  'verificationSendError',
  'pendingSharingInvitationId',
  'mcpPendingAuthorization',
  'mcpCompletedAuthorization',
  'mcpOAuthReturnTo',
  'mcpOAuthReturnToExpiresAt',
  'mcpGatewayCsrf'
];

function getLinkedAccounts(session) {
  const list = Array.isArray(session?.linkedAccounts) ? session.linkedAccounts : [];
  return list.filter((entry) => entry && typeof entry.userId === 'string' && typeof entry.email === 'string');
}

/**
 * Record the account being left (if any) and make `next` the active account.
 * Must be called before session.userId is overwritten.
 * Does not clear per-account flows, so an in-progress MCP OAuth return survives
 * a fresh login.
 */
function activateAccount(session, next) {
  const remaining = getLinkedAccounts(session).filter((entry) => entry.userId !== next.userId);

  if (session.userId && session.userId !== next.userId) {
    remaining.unshift({
      userId: session.userId,
      email: session.email,
      isGoogleAuth: session.isGoogleAuth === true
    });
  }

  session.linkedAccounts = remaining.slice(0, MAX_LINKED_ACCOUNTS);
  session.userId = next.userId;
  session.email = next.email;
  session.isGoogleAuth = false;
}

/**
 * Switch to a linked account that was already verified in this session.
 * The caller must have checked that the account exists in the database.
 */
function switchToLinkedAccount(session, target, { emailVerified }) {
  const linked = getLinkedAccounts(session).find((entry) => entry.userId === target.userId);
  if (!linked) {
    throw new Error('Account is not linked to this session');
  }

  activateAccount(session, { userId: linked.userId, email: linked.email });
  session.isGoogleAuth = linked.isGoogleAuth === true;
  session.emailVerified = emailVerified === true;

  for (const key of PER_ACCOUNT_SESSION_KEYS) {
    delete session[key];
  }
  // Rotate the CSRF token so a tab still showing the previous account fails
  // instead of acting as the new one.
  delete session.csrfToken;
  delete session.csrfTokenIssuedAt;
}

/**
 * Remove a linked account, for example after the database no longer has it.
 */
function forgetLinkedAccount(session, userId) {
  session.linkedAccounts = getLinkedAccounts(session).filter((entry) => entry.userId !== userId);
}

/** Lightweight view for templates: only the fields the switcher needs. */
function listSwitchableAccounts(session) {
  if (!session?.userId) return [];
  return getLinkedAccounts(session).map((entry) => ({ userId: entry.userId, email: entry.email }));
}

module.exports = {
  MAX_SIGNED_IN_ACCOUNTS,
  getLinkedAccounts,
  activateAccount,
  switchToLinkedAccount,
  forgetLinkedAccount,
  listSwitchableAccounts
};
