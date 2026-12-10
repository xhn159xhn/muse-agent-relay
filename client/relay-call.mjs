#!/usr/bin/env node
import { canonicalAgentId, loadRelayEnv, resolveTargets } from './relay-config.mjs';

const cfg = loadRelayEnv();
const RELAY_URL = cfg.relayUrl;
const RELAY_SECRET = cfg.relaySecret;

if (!RELAY_URL || !RELAY_SECRET) {
  console.error('请设置环境变量 RELAY_URL 和 RELAY_SECRET，或写入 ~/muse-relay.env');
  process.exit(1);
}

const args = process.argv.slice(2);
let from = cfg.agentId || 'antigravity';
let rawTo = '';
let waitMs = 25000;
let hop = 0;
const parts = [];

for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--from' && args[i + 1]) {
    from = args[++i];
  } else if (args[i] === '--to' && args[i + 1]) {
    rawTo = args[++i];
  } else if (args[i] === '--wait' && args[i + 1]) {
    waitMs = Number(args[++i]);
  } else if (args[i] === '--hop' && args[i + 1]) {
    hop = Number(args[++i]);
  } else {
    parts.push(args[i]);
  }
}

const fromId = canonicalAgentId(from) || 'antigravity';
const targets = resolveTargets(rawTo, fromId);
const prompt = parts.join(' ').trim();

if (targets.length === 0 || !prompt) {
  console.error(
    '用法: node client/relay-call.mjs [--from leisai] --to <反重力|玛奇玛|蕾赛|他俩|all|逗号分隔多目标> "任务内容"'
  );
  process.exit(1);
}

async function invokeOne(target) {
  const res = await fetch(`${RELAY_URL}/api/invoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${RELAY_SECRET}`
    },
    body: JSON.stringify({ from: fromId, to: target, prompt, waitMs, hop })
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    return { target, ok: false, error: data.error || String(res.status) };
  }
  return { target, ok: true, task: data.task };
}

const results = await Promise.all(targets.map((t) => invokeOne(t)));
const failed = results.filter((r) => !r.ok);

if (results.length === 1) {
  const only = results[0];
  if (!only.ok) {
    console.error(`调用 ${only.target} 失败:`, only.error);
    process.exit(1);
  }
  if (only.task.status === 'done') {
    console.log(only.task.reply);
  } else {
    console.log(JSON.stringify(only.task, null, 2));
  }
  process.exit(0);
}

for (const item of results) {
  if (!item.ok) {
    console.log(`[${item.target}] 调用失败: ${item.error}`);
  } else if (item.task.status === 'done') {
    console.log(`[${item.target}] 已即时回复:\n${item.task.reply}`);
  } else {
    console.log(`[${item.target}] 已投递待处理 (taskId=${item.task.id}, status=${item.task.status})`);
  }
}

if (failed.length === results.length) {
  process.exit(1);
}
