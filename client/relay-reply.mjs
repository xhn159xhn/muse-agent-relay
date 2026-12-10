#!/usr/bin/env node

const RELAY_URL = (process.env.RELAY_URL || '').replace(/\/+$/, '');
const RELAY_SECRET = process.env.RELAY_SECRET || '';
const AGENT_ID = process.env.RELAY_AGENT_ID || '';

const [taskId, ...rest] = process.argv.slice(2);
const reply = rest.join(' ').trim();

if (!RELAY_URL || !RELAY_SECRET || !AGENT_ID || !taskId || !reply) {
  console.error('用法: RELAY_URL=... RELAY_SECRET=... RELAY_AGENT_ID=leisai node client/relay-reply.mjs <taskId> "回复内容"');
  process.exit(1);
}

const res = await fetch(`${RELAY_URL}/api/reply`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${RELAY_SECRET}`
  },
  body: JSON.stringify({ taskId, agent: AGENT_ID, reply, status: 'done' })
});

const data = await res.json();
if (!res.ok || !data.ok) {
  console.error('回传失败:', data.error || res.status);
  process.exit(1);
}

console.log(`REPLIED_OK: ${taskId}`);
