const express = require('express');
const request = require('supertest');

function buildApp({ userRows = {} } = {}) {
  jest.resetModules();
  const session = {
    save(callback) { callback(null); }
  };
  const fetchUserForSession = jest.fn(async (userId) => {
    const row = userRows[userId];
    return {
      result: { rows: row ? [{ user_id: userId, email: row.email, email_verified: row.emailVerified }] : [] },
      emailVerificationChecked: true
    };
  });

  jest.doMock('passport', () => ({ authenticate: () => (_req, _res, next) => next() }));
  jest.doMock('../../src/services/authService', () => {
    const { activateAccount } = jest.requireActual('../../src/services/linkedAccounts');
    return {
      registerUser: jest.fn(), validateCredentials: jest.fn(),
      createSession: jest.fn(async (req, user) => activateAccount(req.session, user)),
      destroySession: jest.fn(), regenerateApiKey: jest.fn()
    };
  });
  jest.doMock('../../src/services/mfaService', () => ({
    buildOtpAuthUrl: jest.fn(), disableUserMfa: jest.fn(), enableUserTotp: jest.fn(),
    generateTotpSecret: jest.fn(), getUserMfaRecord: jest.fn(), isPendingMfaExpired: jest.fn(() => false),
    isUserMfaEnabled: jest.fn(async () => false), verifyTotpToken: jest.fn(), verifyUserMfaCode: jest.fn(),
    verifyUserTotpToken: jest.fn()
  }));
  jest.doMock('../../src/services/emailService', () => ({
    sendVerificationEmail: jest.fn(), verifyEmailToken: jest.fn(), verifyEmailCode: jest.fn(),
    resendVerificationEmail: jest.fn(), isEmailVerified: jest.fn()
  }));
  jest.doMock('../../src/middleware/authMiddleware', () => ({
    protectRoute: (_req, _res, next) => next(),
    fetchUserForSession
  }));
  jest.doMock('../../src/middleware/rateLimitMiddleware', () => ({ authRateLimiter: (_req, _res, next) => next() }));
  jest.doMock('../../src/middleware/csrfMiddleware', () => ({
    csrfProtection: (_req, _res, next) => next(), validateCsrfToken: (_req, _res, next) => next()
  }));
  jest.doMock('../../src/utils/securityLogger', () => ({ logAuthenticationFailure: jest.fn() }));
  jest.doMock('../../src/db/connection', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
  jest.doMock('../../src/utils/validation', () => ({
    isValidEmail: jest.fn(() => true), validatePasswordStrength: jest.fn(() => ({ valid: true }))
  }));
  jest.doMock('../../src/utils/apiGuideGenerator', () => ({
    generateApiGuide: jest.fn(), generateDirectSetupScript: jest.fn(), generateMainCLIScript: jest.fn()
  }));
  jest.doMock('../../src/utils/encryptionHelper', () => ({ generateEncryptionSalt: jest.fn() }));
  jest.doMock('../../src/utils/modelCatalog', () => ({ getProviderModelCatalog: jest.fn().mockResolvedValue([]) }));
  jest.doMock('../../src/utils/agentStopUtils', () => ({ readPidFromFile: jest.fn(), terminateProcessWithEscalation: jest.fn() }));
  jest.doMock('../../src/services/agentRuntimeConfigService', () => ({
    DEFAULT_DASHBOARD_CONFIG: {}, loadAgentRuntimeState: jest.fn(), persistAgentRuntimeState: jest.fn(), syncRuntimeStateToFilesystem: jest.fn()
  }));
  jest.doMock('../../public/js/marble-generator', () => ({ generateMarble: jest.fn(() => '<svg></svg>') }));

  const pageRoutes = require('../../src/routes/pageRoutes');
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = session;
    res.locals.csrfToken = 'csrf';
    res.render = (_view, locals) => res.status(200).json(locals);
    next();
  });
  app.use(pageRoutes);
  return { app, session, fetchUserForSession };
}

function signedInWithTwoAccounts(session) {
  session.userId = 'user-b';
  session.email = 'b@example.com';
  session.linkedAccounts = [{ userId: 'user-a', email: 'a@example.com', isGoogleAuth: false }];
  session.csrfToken = 'old-token';
  session.csrfTokenIssuedAt = 1;
  return session;
}

const USERS = {
  'user-a': { email: 'a@example.com', emailVerified: true },
  'user-b': { email: 'b@example.com', emailVerified: true }
};

describe('account switching routes', () => {
  test('POST /account/switch makes a linked account active without a new login', async () => {
    const { app, session } = buildApp({ userRows: USERS });
    signedInWithTwoAccounts(session);

    const res = await request(app).post('/account/switch').type('form').send({ userId: 'user-a' });

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/dashboard');
    expect(session.userId).toBe('user-a');
    expect(session.email).toBe('a@example.com');
    expect(session.linkedAccounts.map((entry) => entry.userId)).toEqual(['user-b']);
    expect(session.emailVerified).toBe(true);
    expect(session.csrfToken).toBeUndefined();
  });

  test('POST /account/switch ignores a user id that is not linked to this session', async () => {
    const { app, session } = buildApp({ userRows: { ...USERS, 'user-x': { email: 'x@example.com', emailVerified: true } } });
    signedInWithTwoAccounts(session);

    const res = await request(app).post('/account/switch').type('form').send({ userId: 'user-x' });

    expect(res.status).toBe(302);
    expect(session.userId).toBe('user-b');
    expect(session.csrfToken).toBe('old-token');
  });

  test('POST /account/switch drops a linked account that no longer exists', async () => {
    const { app, session } = buildApp({ userRows: { 'user-b': USERS['user-b'] } });
    signedInWithTwoAccounts(session);

    const res = await request(app).post('/account/switch').type('form').send({ userId: 'user-a' });

    expect(res.status).toBe(302);
    expect(session.userId).toBe('user-b');
    expect(session.linkedAccounts).toEqual([]);
  });

  test('POST /account/switch does nothing for a signed-out visitor', async () => {
    const { app, session } = buildApp({ userRows: USERS });

    const res = await request(app).post('/account/switch').type('form').send({ userId: 'user-a' });

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/');
    expect(session.userId).toBeUndefined();
  });

  test('GET /account/add shows the sign-in form to a signed-in user', async () => {
    const { app, session } = buildApp({ userRows: USERS });
    signedInWithTwoAccounts(session);

    const res = await request(app).get('/account/add');
    expect(res.status).toBe(200);
    expect(res.body.addingAccount).toBe(true);
  });

  test('GET /account/add sends a signed-out visitor to the landing page', async () => {
    const { app } = buildApp({ userRows: USERS });
    const res = await request(app).get('/account/add');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/');
  });

  test('GET /login/2fa shows a pending challenge even while another account is signed in', async () => {
    const { app, session } = buildApp({ userRows: USERS });
    signedInWithTwoAccounts(session);
    session.pendingMfa = { userId: 'user-a', email: 'a@example.com', createdAt: new Date().toISOString() };

    const res = await request(app).get('/login/2fa');

    expect(res.status).toBe(200);
    expect(res.body.mfaChallenge).toEqual({ email: 'a@example.com' });
  });

  test('GET /login/2fa redirects a signed-in user when there is no pending challenge', async () => {
    const { app, session } = buildApp({ userRows: USERS });
    signedInWithTwoAccounts(session);

    const res = await request(app).get('/login/2fa');

    expect(res.status).toBe(302);
  });
});
