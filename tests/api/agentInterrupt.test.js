const express = require('express');
const request = require('supertest');
const { v4: uuidv4 } = require('uuid');

const { createTestDatabase, applyRuntimeUserColumns, seedUser, applyArchiveSchema } = require('../utils/pgMemTestUtils');

// One database behind both the owner API and the agent API, so the whole
// interrupt round trip runs: owner request -> runner heartbeat -> ack clears.
async function createContext() {
  jest.resetModules();
  const { db, pool, query } = createTestDatabase();
  db.public.registerFunction({
    name: 'jsonb_set',
    args: ['jsonb', db.public.getType('text').asArray(), 'jsonb'],
    returns: 'jsonb',
    implementation: (target, keys, value) => ({ ...target, [keys[0]]: value }),
  });
  await applyRuntimeUserColumns(query);
  await applyArchiveSchema(query);
  await query('ALTER TABLE agents ADD COLUMN IF NOT EXISTS stop_requested_at TIMESTAMP DEFAULT NULL');
  await query('ALTER TABLE user_messages ADD COLUMN IF NOT EXISTS hidden_from_agent BOOLEAN DEFAULT FALSE');
  const { userId } = await seedUser(query);

  jest.doMock('../../src/db/connection', () => ({ query: (text, params) => query(text, params), getClient: () => pool.connect(), pool }));
  jest.doMock('../../src/utils/securityLogger', () => ({ logUnauthorizedAccess: jest.fn(), logApiKeyUsage: jest.fn(), logRateLimitViolation: jest.fn() }));
  jest.doMock('../../src/utils/logger', () => ({ logInfo: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }));
  jest.doMock('../../src/middleware/authMiddleware', () => ({ ...jest.requireActual('../../src/middleware/authMiddleware'), requireApiKey: (req, _res, next) => { req.user = { userId }; next(); } }));
  jest.doMock('../../src/middleware/rateLimitMiddleware', () => ({
    userPollingRateLimiter: (_req, _res, next) => next(),
    agentPollingRateLimiter: (_req, _res, next) => next(),
    agentApiRateLimiter: (_req, _res, next) => next(),
    agentMessageIngressRateLimiter: (_req, _res, next) => next(),
    feedbackRateLimiter: (_req, _res, next) => next(),
  }));
  jest.doMock('../../src/services/ttsService', () => ({ getAudioUrl: jest.fn().mockResolvedValue(null) }));

  const userApp = express();
  userApp.use(express.json());
  userApp.use((req, _res, next) => { req.session = { userId }; next(); });
  userApp.use('/api/user', require('../../src/routes/userApiRoutes'));
  const agentApp = express();
  agentApp.use(express.json());
  agentApp.use('/api/agent', require('../../src/routes/agentApiRoutes'));

  const agentId = uuidv4();
  await query('INSERT INTO agents (agent_id, user_id, agent_name, position) VALUES ($1, $2, $3, $4)', [agentId, userId, 'Worker', 1]);
  const inProgress = uuidv4();
  const queued = uuidv4();
  await query("INSERT INTO user_messages (user_message_id, agent_id, content, created_at) VALUES ($1, $2, 'long task', NOW() - INTERVAL '1 minute')", [inProgress, agentId]);
  await query("INSERT INTO user_messages (user_message_id, agent_id, content) VALUES ($1, $2, 'do this instead')", [queued, agentId]);
  return { userApp, agentApp, query, userId, agentId, inProgress, queued };
}

const heartbeat = (app, body = {}) => request(app).post('/api/agent/heartbeat').send({ agentName: 'Worker', isWorking: true, ...body });

describe('Interrupt and send', () => {
  afterEach(() => { jest.resetModules(); jest.clearAllMocks(); });

  it('refuses agents whose runner has not reported interrupt support', async () => {
    const { userApp, agentApp, agentId, inProgress } = await createContext();
    await heartbeat(agentApp).expect(200);
    const res = await request(userApp).post(`/api/user/agents/${agentId}/interrupt`).send({ messageId: inProgress }).expect(409);
    expect(res.body.error.code).toBe('INTERRUPT_UNSUPPORTED');
    const list = await request(userApp).get('/api/user/agents').expect(200);
    expect(list.body.agents.find(agent => agent.agentId === agentId).supportsInterrupt).toBe(false);
  });

  it('runs owner request -> heartbeat -> ack and never leaves a request for a later turn', async () => {
    const { userApp, agentApp, query, agentId, inProgress, queued } = await createContext();
    await heartbeat(agentApp, { capabilities: { interrupt: true } }).expect(200);
    const list = await request(userApp).get('/api/user/agents').expect(200);
    expect(list.body.agents.find(agent => agent.agentId === agentId).supportsInterrupt).toBe(true);

    const requested = await request(userApp).post(`/api/user/agents/${agentId}/interrupt`).send({ messageId: inProgress });
    expect(requested.body).toMatchObject({ status: 'requested' });
    const seen = await heartbeat(agentApp, { capabilities: { interrupt: true } }).expect(200);
    expect(seen.body.interrupt).toMatchObject({ messageId: inProgress });
    expect(seen.body.stopRequested).toBe(false);

    await request(agentApp).post('/api/agent/responses/ack').set('X-Agent-Name', 'Worker')
      .send({ messageId: inProgress, responseType: 'text' }).expect(200);
    const after = await heartbeat(agentApp, { capabilities: { interrupt: true } }).expect(200);
    expect(after.body.interrupt).toBeNull();
    // Acknowledging a different message never clears someone else's request.
    await request(userApp).post(`/api/user/agents/${agentId}/interrupt`).send({ messageId: queued }).expect(200);
    await request(agentApp).post('/api/agent/responses/ack').set('X-Agent-Name', 'Worker')
      .send({ messageId: inProgress, responseType: 'text' }).expect(200);
    const row = (await query('SELECT interrupt_message_id FROM agents WHERE agent_id = $1', [agentId])).rows[0];
    expect(row.interrupt_message_id).toBe(queued);
  });

  it('clears a request the runner reports it will not act on', async () => {
    const { userApp, agentApp, agentId, inProgress } = await createContext();
    await heartbeat(agentApp, { capabilities: { interrupt: true } }).expect(200);
    await request(userApp).post(`/api/user/agents/${agentId}/interrupt`).send({ messageId: inProgress }).expect(200);
    await heartbeat(agentApp, { interruptHandled: uuidv4() }).expect(200);
    expect((await heartbeat(agentApp)).body.interrupt).toMatchObject({ messageId: inProgress });
    const cleared = await heartbeat(agentApp, { interruptHandled: inProgress }).expect(200);
    expect(cleared.body.interrupt).toBeNull();
    expect((await heartbeat(agentApp)).body.interrupt).toBeNull();
  });

  it('rejects finished, hidden, foreign and malformed targets', async () => {
    const { userApp, agentApp, query, agentId, inProgress } = await createContext();
    await heartbeat(agentApp, { capabilities: { interrupt: true } }).expect(200);
    await request(userApp).post(`/api/user/agents/${agentId}/interrupt`).send({ messageId: 'nope' }).expect(400);
    await request(userApp).post(`/api/user/agents/${agentId}/interrupt`).send({ messageId: uuidv4() }).expect(409);
    await query('UPDATE user_messages SET read_at = NOW() WHERE user_message_id = $1', [inProgress]);
    const finished = await request(userApp).post(`/api/user/agents/${agentId}/interrupt`).send({ messageId: inProgress }).expect(409);
    expect(finished.body.error.code).toBe('TURN_ALREADY_FINISHED');
    const hidden = uuidv4();
    await query("INSERT INTO user_messages (user_message_id, agent_id, content, hidden_from_agent) VALUES ($1, $2, 'note', TRUE)", [hidden, agentId]);
    await request(userApp).post(`/api/user/agents/${agentId}/interrupt`).send({ messageId: hidden }).expect(409);

    const otherUser = uuidv4();
    await seedUser(query, { userId: otherUser, email: 'other@test.com', apiKey: 'other-api-key' });
    const foreign = uuidv4();
    await query('INSERT INTO agents (agent_id, user_id, agent_name, position) VALUES ($1, $2, $3, $4)', [foreign, otherUser, 'Theirs', 1]);
    await request(userApp).post(`/api/user/agents/${foreign}/interrupt`).send({ messageId: inProgress }).expect(403);
    const row = (await query('SELECT interrupt_message_id FROM agents WHERE agent_id = $1', [agentId])).rows[0];
    expect(row.interrupt_message_id).toBeNull();
  });
});
