#!/usr/bin/env node

const RELAY_URL = (process.env.RELAY_URL || '').replace(/\/+$/, '');
const RELAY_SECRET = process.env.RELAY_SECRET || '';

if (!RELAY_URL || !RELAY_SECRET) {
  console.error('请设置环境变量 RELAY_URL 和 RELAY_SECRET');
  process.exit(1);
}

const args = process.argv.slice(2);
let from = process.env.RELAY_AGENT_ID || 'antigravity';
let to = '';
let waitMs = 25000;
let hop = 0;
const parts = [];

for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--from' && args[i + 1]) {
    from = args[++i];
  } else if (args[i] === '--to' && args[i + 1]) {
    to = args[++i];
  } else if (args[i] === '--wait' && args[i + 1]) {
    waitMs = Number(args[++i]);
  } else if (args[i] === '--hop' && args[i + 1]) {
    hop = Number(args[++i]);
  } else {
    parts.push(args[i]);
  }
}

const prompt = parts.join(' ').trim();
if (!to || !prompt) {
  console.error('用法: node client/relay-call.mjs --from antigravity --to leisai "任务内容"');
  process.exit(1);
}

const res = await fetch(`${RELAY_URL}/api/invoke`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${RELAY_SECRET}`
  },
  body: JSON.stringify({ from, to, prompt, waitMs, hop })
});

const data = await res.json();
if (!res.ok || !data.ok) {
  console.error('调用失败:', data.error || res.status);
  process.exit(1);
}

const task = data.task;
if (task.status === 'done') {
  console.log(task.reply);
} else {
  console.log(JSON.stringify(task, null, 2));
}
