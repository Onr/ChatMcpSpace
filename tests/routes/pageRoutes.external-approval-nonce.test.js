const express = require('express');
const request = require('supertest');
const { JSDOM } = require('jsdom');

function buildApp() {
  jest.resetModules();
  jest.doMock('passport', () => ({ authenticate: () => (_req, _res, next) => next() }));
  jest.doMock('../../src/services/authService', () => ({}));
  jest.doMock('../../src/services/mfaService', () => ({}));
  jest.doMock('../../src/services/emailService', () => ({}));
  jest.doMock('../../src/middleware/authMiddleware', () => ({
    protectRoute: (req, _res, next) => { req.user = { userId: '11111111-1111-4111-8111-111111111111' }; next(); }
  }));
  jest.doMock('../../src/middleware/rateLimitMiddleware', () => ({ authRateLimiter: (_req, _res, next) => next() }));
  jest.doMock('../../src/middleware/csrfMiddleware', () => ({ csrfProtection: (_req, _res, next) => next(), validateCsrfToken: (_req, _res, next) => next() }));
  jest.doMock('../../src/utils/securityLogger', () => ({ logAuthenticationFailure: jest.fn() }));
  jest.doMock('../../src/db/connection', () => ({
    query: jest.fn().mockResolvedValue({ rows: [] })
  }));
  jest.doMock('../../src/utils/validation', () => ({}));
  jest.doMock('../../src/utils/apiGuideGenerator', () => ({}));
  jest.doMock('../../src/utils/encryptionHelper', () => ({}));
  jest.doMock('../../src/utils/localMode', () => ({ isLocalAuthMode: () => false }));
  jest.doMock('../../src/utils/modelCatalog', () => ({}));
  jest.doMock('../../src/utils/agentStopUtils', () => ({}));
  jest.doMock('../../src/services/agentRuntimeConfigService', () => ({}));
  jest.doMock('../../public/js/marble-generator', () => ({}));
  jest.doMock('../../src/shared/chatThreadService', () => ({}));

  const app = express();
  app.use((req, _res, next) => { req.session = {}; next(); });
  app.use((req, res, next) => {
    res.locals.csrfToken = 'test';
    res.locals.cspNonce = 'approval-test-nonce';
    res.set('Content-Security-Policy', "script-src 'self' 'nonce-approval-test-nonce'");
    res.render = (view, locals) => res.status(200).json({ view, ...locals });
    next();
  });
  app.use(require('../../src/routes/pageRoutes'));
  return app;
}


afterEach(() => {
  jest.resetModules();
  jest.clearAllMocks();
});

async function renderApproval(fetchMock) {
  const response = await request(buildApp())
    .get('/settings/external-agents/approve')
    .query({ provider: 'custom', agentName: 'Approval regression' }).expect(200);
  const dom = new JSDOM(response.text, { runScripts: 'outside-only' });
  const script = dom.window.document.querySelector('script');
  // jsdom does not enforce CSP. Check the actual response policy/nonce before
  // executing the rendered handler, so this fails for the original silent no-op.
  expect(script.getAttribute('nonce')).toBe('approval-test-nonce');
  expect(response.headers['content-security-policy']).toContain("'nonce-approval-test-nonce'");
  dom.window.fetch = fetchMock;
  dom.window.eval(script.textContent);
  dom.window.document.getElementById('collaborationMode').value = 'disabled';
  dom.window.document.getElementById('collaborationGroups').value = '';
  return dom;
}

async function clickAndWait(dom) {
  dom.window.document.getElementById('approveButton').click();
  await new Promise(resolve => setTimeout(resolve, 0));
}
test('approval script carries the CSP nonce and shows the pairing code on click', async () => {
  const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ pairingCode: 'ABCDE-FG234', expiresAt: '2030-01-01T00:00:00Z' }) });
  const dom = await renderApproval(fetchMock);
  await clickAndWait(dom);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toBe('/api/user/external-agents/pairing-codes');
  expect(options.method).toBe('POST');
  expect(dom.window.document.getElementById('result').textContent).toContain('ABCDE-FG234');
});


test('the one-time pairing code can be copied from the browser', async () => {
  const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ pairingCode: 'ABCDE-FG234', expiresAt: '2030-01-01T00:00:00Z' }) });
  const dom = await renderApproval(fetchMock);
  const copyButton = dom.window.document.getElementById('copyCodeButton');
  expect(copyButton.hidden).toBe(true);
  await clickAndWait(dom);
  expect(copyButton.hidden).toBe(false);
  const writeText = jest.fn().mockResolvedValue(undefined);
  Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: { writeText } });
  copyButton.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(writeText).toHaveBeenCalledWith('ABCDE-FG234');
  expect(copyButton.textContent).toBe('Copied');
});
