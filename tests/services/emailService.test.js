const mockQuery = jest.fn();
const mockCreateTransport = jest.fn();
const mockSendMail = jest.fn();
const mockVerify = jest.fn();
const mockReadFileSync = jest.fn();

jest.mock('../../src/db/connection', () => ({
  query: (...args) => mockQuery(...args)
}));

jest.mock('nodemailer', () => ({
  createTransport: (...args) => mockCreateTransport(...args)
}));

jest.mock('fs', () => ({
  readFileSync: (...args) => mockReadFileSync(...args)
}));

describe('emailService', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();

    process.env.EMAIL_USER = 'test@example.com';
    process.env.EMAIL_PASSWORD = 'password';

    mockSendMail.mockResolvedValue({ messageId: 'message-1' });
    mockVerify.mockResolvedValue(true);
    mockCreateTransport.mockReturnValue({
      sendMail: mockSendMail,
      verify: mockVerify
    });
    mockReadFileSync.mockReturnValue(Buffer.from('logo-bytes'));
    mockQuery.mockImplementation((text) => {
      if (text.includes('INSERT INTO email_logs')) {
        return Promise.resolve({ rows: [{ log_id: 'log-1', created_at: new Date() }] });
      }

      return Promise.resolve({ rows: [] });
    });
  });

  afterEach(() => {
    delete process.env.EMAIL_USER;
    delete process.env.EMAIL_PASSWORD;
  });

  it('creates a hardened transport and inlines the logo attachment when sending verification email', async () => {
    const emailService = require('../../src/services/emailService');

    const result = await emailService.sendVerificationEmail('user-1', 'person@example.com', { ip: '127.0.0.1' });

    expect(result).toMatchObject({ success: true, messageId: 'message-1', logId: 'log-1' });
    expect(mockCreateTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false,
      auth: { user: 'test@example.com', pass: 'password' },
      disableFileAccess: true,
      disableUrlAccess: true,
      pool: true,
      maxConnections: 5,
      maxMessages: 100,
      rateDelta: 1000,
      rateLimit: 5
    }));
    expect(mockReadFileSync).toHaveBeenCalledWith(expect.stringMatching(/public\/images\/logo\.png$/));
    expect(mockSendMail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'person@example.com',
      attachments: [
        expect.objectContaining({
          filename: 'logo.png',
          content: Buffer.from('logo-bytes'),
          cid: 'logo'
        })
      ]
    }));

    const sentMail = mockSendMail.mock.calls[0][0];
    expect(sentMail.attachments[0]).not.toHaveProperty('path');
  });

  it('verifies the configured transport connection', async () => {
    const emailService = require('../../src/services/emailService');

    await expect(emailService.verifyEmailConnection()).resolves.toBe(true);
    expect(mockVerify).toHaveBeenCalledTimes(1);
  });
});

describe('emailService delayed (old, undelivered) verification resend', () => {
  const DELAY_PHRASE = 'Sorry for the delay';

  function mockResend({ isOld, wasDelivered }) {
    mockQuery.mockImplementation((text) => {
      if (text.includes('INSERT INTO email_logs')) {
        return Promise.resolve({ rows: [{ log_id: 'log-1', created_at: new Date() }] });
      }
      if (text.includes('SELECT user_id, email, email_verified FROM users')) {
        return Promise.resolve({ rows: [{ user_id: 'user-1', email: 'old@example.com', email_verified: false }] });
      }
      if (text.includes('COUNT(*)')) {
        return Promise.resolve({ rows: [{ count: '0' }] });
      }
      if (text.includes('AS is_old')) {
        return Promise.resolve({ rows: [{ is_old: isOld }] });
      }
      if (text.includes('FROM email_logs') && text.includes("status IN ('sent', 'delivered')")) {
        return Promise.resolve({ rows: wasDelivered ? [{ log_id: 'log-0' }] : [] });
      }
      return Promise.resolve({ rows: [] });
    });
  }

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    process.env.EMAIL_USER = 'test@example.com';
    process.env.EMAIL_PASSWORD = 'password';
    mockSendMail.mockResolvedValue({ messageId: 'message-2' });
    mockVerify.mockResolvedValue(true);
    mockCreateTransport.mockReturnValue({ sendMail: mockSendMail, verify: mockVerify });
    mockReadFileSync.mockReturnValue(Buffer.from('logo-bytes'));
  });

  afterEach(() => {
    delete process.env.EMAIL_USER;
    delete process.env.EMAIL_PASSWORD;
  });

  it('explains the delay in both HTML and text when an old request was never delivered', async () => {
    mockResend({ isOld: true, wasDelivered: false });
    const emailService = require('../../src/services/emailService');

    const result = await emailService.resendVerificationEmail('old@example.com');

    expect(result.success).toBe(true);
    const sentMail = mockSendMail.mock.calls[0][0];
    expect(sentMail.html).toContain(DELAY_PHRASE);
    expect(sentMail.text).toContain(DELAY_PHRASE);
  });

  it('does not add the delay note when an earlier verification email was delivered', async () => {
    mockResend({ isOld: true, wasDelivered: true });
    const emailService = require('../../src/services/emailService');

    await emailService.resendVerificationEmail('old@example.com');

    const sentMail = mockSendMail.mock.calls[0][0];
    expect(sentMail.html).not.toContain(DELAY_PHRASE);
    expect(sentMail.text).not.toContain(DELAY_PHRASE);
  });

  it('does not add the delay note to a brand-new account', async () => {
    mockResend({ isOld: false, wasDelivered: false });
    const emailService = require('../../src/services/emailService');

    await emailService.resendVerificationEmail('old@example.com');

    const sentMail = mockSendMail.mock.calls[0][0];
    expect(sentMail.html).not.toContain(DELAY_PHRASE);
    expect(sentMail.text).not.toContain(DELAY_PHRASE);
  });

  it('does not add the delay note to a normal signup verification email', async () => {
    mockResend({ isOld: true, wasDelivered: false });
    const emailService = require('../../src/services/emailService');

    await emailService.sendVerificationEmail('user-1', 'new@example.com');

    const sentMail = mockSendMail.mock.calls[0][0];
    expect(sentMail.html).not.toContain(DELAY_PHRASE);
  });
});
