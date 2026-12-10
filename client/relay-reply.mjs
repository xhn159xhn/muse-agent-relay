#!/usr/bin/env node
import { loadRelayEnv } from './relay-config.mjs';

const cfg = loadRelayEnv();
const RELAY_URL = cfg.relayUrl;
const RELAY_SECRET = cfg.relaySecret;
const AGENT_ID = cfg.agentId;

const [taskId, ...rest] = process.argv.slice(2);
const reply = rest.join(' ').trim();

if (!RELAY_URL || !RELAY_SECRET || !AGENT_ID || !taskId || !reply) {
  console.error('用法: node client/relay-reply.mjs <taskId> "回复内容"（需配置环境变量或 ~/muse-relay.env）');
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
