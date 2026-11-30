'use strict';

async function hasAudience(client) {
  return (await client.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='shared_messages' AND column_name='recipient_principals'`)).rows.length > 0;
}

function visibleTo(message, principal) {
  const recipients = message.recipient_principals || [];
  return !recipients.length || recipients.some(target => target.kind === principal.kind && target.id === principal.id);
}

// An owner note for the agent: written by the owner and delivered to nobody
// but the owner (the agent always reads its own conversation).
function agentOnly(message, ownerId) {
  const recipients = message?.recipient_principals || [];
  return Boolean(message?.sender_user_id && message.sender_user_id === ownerId && recipients.length === 1 &&
    recipients[0].kind === 'user' && recipients[0].id === ownerId);
}

async function hasHistorySetting(client) {
  return (await client.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='shared_conversations' AND column_name='share_history'`)).rows.length > 0;
}

// When the owner hides earlier history, a member only sees messages sent after
// the sequence recorded when they joined. Owners and agents always see it all;
// members who joined before the setting existed (NULL floor) keep full history.
async function historyFloor(client, roomId, viewer) {
  if (!viewer || viewer.kind === 'agent' || !await hasHistorySetting(client)) return 0;
  const room = (await client.query('SELECT owner_id,share_history FROM shared_conversations WHERE id=$1', [roomId])).rows[0];
  if (!room || room.share_history !== false || viewer.kind === 'user' && viewer.id === room.owner_id) return 0;
  const row = viewer.kind === 'guest'
    ? (await client.query('SELECT history_from_seq FROM shared_guest_members WHERE conversation_id=$1 AND guest_id=$2', [roomId, viewer.id])).rows[0]
    : (await client.query('SELECT history_from_seq FROM shared_members WHERE conversation_id=$1 AND user_id=$2', [roomId, viewer.id])).rows[0];
  const floor = Number(row?.history_from_seq || 0);
  return Number.isSafeInteger(floor) && floor > 0 ? floor : 0;
}

function historyClause(floor, alias = 'm') {
  return floor > 0 ? `AND ${alias}.seq>${Math.floor(Number(floor))}` : '';
}

const MEMBER_TABLES = { shared_members: 'user_id', shared_guest_members: 'guest_id' };
// Record where a newly invited or joining person's history starts.
async function stampHistoryStart(client, table, conversationId, memberId) {
  const column = MEMBER_TABLES[table];
  if (!column || !await hasHistorySetting(client)) return;
  await client.query(`UPDATE ${table} SET history_from_seq=(SELECT COALESCE(MAX(seq),0) FROM shared_messages WHERE conversation_id=$1)
    WHERE conversation_id=$1 AND ${column}=$2`, [conversationId, memberId]);
}

async function visibilityFilter(client, principal, parameter = 3, alias = 'm') {
  if (!principal || !await hasAudience(client)) return '';
  return `AND (${alias}.recipient_principals='[]'::jsonb OR ${alias}.recipient_principals @> $${parameter}::jsonb)`;
}

async function visibleMessage(client, roomId, messageId, principal) {
  const filter = await visibilityFilter(client, principal);
  const floor = historyClause(await historyFloor(client, roomId, principal));
  return (await client.query(`SELECT m.id FROM shared_messages m WHERE m.conversation_id=$1 AND m.id=$2 ${filter} ${floor}`,
    [roomId, messageId, ...(filter ? [JSON.stringify([principal])] : [])])).rows[0];
}

module.exports = { hasAudience, visibleTo, agentOnly, hasHistorySetting, historyFloor, historyClause, stampHistoryStart, visibilityFilter, visibleMessage };
