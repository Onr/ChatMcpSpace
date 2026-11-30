// Database for the key-recovery suites. pg-mem by default; with
// SHARED_TEST_DATABASE_URL set, an isolated schema on that real PostgreSQL
// (point it only at a disposable scratch cluster, never at a live database).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIGRATIONS = ['042_add_shared_conversations.sql', '064_add_sharing_switch.sql', '054_add_agent_chat_threads.sql',
  '055_add_shared_history_imports.sql', '056_add_conversation_invitations.sql', '057_add_shared_message_recipients.sql',
  '058_add_shared_agent_read_receipts.sql', '069_agent_key_recovery.sql']
  .map(name => fs.readFileSync(path.join(__dirname, '../../src/db/migrations', name), 'utf8'));
const SCHEMA = fs.readFileSync(path.join(__dirname, '../../src/db/schema.sql'), 'utf8');

async function openDb() {
  let fixture;
  if (process.env.SHARED_TEST_DATABASE_URL) {
    const { Pool } = require('pg');
    const schema = 'key_recovery_test_' + crypto.randomUUID().replace(/-/g, '');
    const admin = new Pool({ connectionString: process.env.SHARED_TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new Pool({ connectionString: process.env.SHARED_TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await pool.query(SCHEMA);
    fixture = {
      real: true, pool, query: (sql, args) => pool.query(sql, args),
      cleanup: async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
    };
  } else {
    const memory = require('pg-mem').newDb();
    memory.public.registerFunction({ name: 'gen_random_uuid', returns: 'uuid', implementation: () => crypto.randomUUID(), impure: true });
    memory.public.none(SCHEMA);
    const { Pool } = memory.adapters.createPg();
    const pool = new Pool();
    fixture = { real: false, pool, query: (sql, args) => pool.query(sql, args), cleanup: () => pool.end() };
  }
  for (const sql of MIGRATIONS) await fixture.query(sql);
  return fixture;
}

module.exports = { openDb };
