'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID: uid } = require('crypto');
const { Pool } = require('pg');
const { seedUser } = require('../utils/pgMemTestUtils');
const root = path.join(__dirname, '../..');
const migration = file => fs.readFileSync(path.join(root, 'src/db/migrations', file), 'utf8');
const deferSql = migration('074_defer_shared_message_fks.sql');

// pg-mem does not model cascade ordering or deferred keys, so this needs real PostgreSQL.
(process.env.SHARED_TEST_DATABASE_URL ? describe : describe.skip)('real PostgreSQL agent delete with shared history', () => {
  let admin, pool, schema, owner, agent, keeper, room, keeperRoom;
  beforeEach(async () => {
    schema = 'agent_delete_' + uid().replace(/-/g, '');
    admin = new Pool({ connectionString: process.env.SHARED_TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: process.env.SHARED_TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await pool.query(fs.readFileSync(path.join(root, 'src/db/schema.sql'), 'utf8'));
    await pool.query(migration('042_add_shared_conversations.sql'));
    owner = await seedUser(pool.query.bind(pool), { email: 'agent-delete-owner@example.test' });
    [agent, keeper, room, keeperRoom] = [uid(), uid(), uid(), uid()];
    await pool.query(`INSERT INTO agents(agent_id,user_id,agent_name,position) VALUES($1,$3,'Doomed',0),($2,$3,'Keeper',1)`, [agent, keeper, owner.userId]);
    await pool.query(`INSERT INTO shared_conversations(id,agent_id,owner_id,title) VALUES($1,$3,$5,'Doomed'),($2,$4,$5,'Keeper')`, [room, keeperRoom, agent, keeper, owner.userId]);
    const batch = uid(), question = uid();
    await pool.query(`INSERT INTO shared_batches(id,conversation_id,agent_id,status) VALUES($1,$2,$3,'answered')`, [batch, room, agent]);
    await pool.query(`INSERT INTO shared_messages(id,conversation_id,sender_agent_id,kind,key_version,batch_id) VALUES($1,$2,$3,'question',1,$4)`, [question, room, agent, batch]);
    await pool.query(`INSERT INTO shared_messages(id,conversation_id,sender_user_id,kind,key_version,question_id) VALUES($1,$2,$3,'answer',1,$4)`, [uid(), room, owner.userId, question]);
    await pool.query(`INSERT INTO shared_files(id,conversation_id,uploader,key_version,bytes,message_id) VALUES($1,$2,'agent',1,'\\x00',$3)`, [uid(), room, question]);
    await pool.query(`INSERT INTO shared_messages(id,conversation_id,sender_agent_id,kind,key_version) VALUES($1,$2,$3,'message',1)`, [uid(), keeperRoom, keeper]);
  });
  afterEach(async () => {
    await pool?.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const count = async table => Number((await pool.query(`SELECT COUNT(*) FROM ${table}`)).rows[0].count);

  test('without the migration, an agent that replied in its shared chat cannot be deleted', async () => {
    await expect(pool.query('DELETE FROM agents WHERE agent_id=$1', [agent])).rejects.toMatchObject({ code: '23503' });
  });

  test('deletes the agent with its chat, batch, answer and file, and leaves other agents alone', async () => {
    await pool.query(deferSql); await pool.query(deferSql);
    await pool.query('DELETE FROM agents WHERE agent_id=$1', [agent]);
    expect((await pool.query('SELECT agent_id FROM agents')).rows).toEqual([{ agent_id: keeper }]);
    expect(await count('shared_conversations')).toBe(1);
    expect(await count('shared_messages')).toBe(1);
    expect(await count('shared_batches')).toBe(0);
    expect(await count('shared_files')).toBe(0);
  });

  test('still refuses to leave a message pointing at a missing agent', async () => {
    await pool.query(deferSql);
    await pool.query('UPDATE shared_conversations SET agent_id=$1 WHERE id=$2', [keeper, room]);
    await expect(pool.query('DELETE FROM agents WHERE agent_id=$1', [agent])).rejects.toMatchObject({ code: '23503' });
  });
});
