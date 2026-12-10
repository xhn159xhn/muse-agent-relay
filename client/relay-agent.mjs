#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const RELAY_URL = (process.env.RELAY_URL || '').replace(/\/+$/, '');
const RELAY_SECRET = process.env.RELAY_SECRET || '';
const AGENT_ID = (process.env.RELAY_AGENT_ID || '').trim().toLowerCase();
const AGENT_NAME = (process.env.RELAY_AGENT_NAME || AGENT_ID).trim();
const EXEC_CMD = process.env.RELAY_EXEC_CMD || '';
const INBOX_PATH = process.env.RELAY_INBOX_PATH || path.join(process.cwd(), `relay-inbox-${AGENT_ID || 'agent'}.jsonl`);

if (!RELAY_URL || !RELAY_SECRET || !AGENT_ID) {
  console.error('请设置环境变量 RELAY_URL、RELAY_SECRET 和 RELAY_AGENT_ID');
  process.exit(1);
}

let resolvedExecCmd = EXEC_CMD;
const handledTasks = new Set();

async function detectMuseCli() {
  if (resolvedExecCmd) return;
  try {
    await execFileAsync('bash', ['-lc', 'command -v muse'], { timeout: 5000 });
    resolvedExecCmd = 'muse exec "$RELAY_PROMPT" --disable-approval';
    console.log('已检测到本机 muse CLI，收到互调任务将秒级自动思考并回传。');
  } catch {
    console.log(`未检测到 muse CLI，收到互调任务将写入 ${INBOX_PATH} 供本账号读取并用 relay-reply.mjs 回传。`);
  }
}

async function sendReplyHttp(taskId, reply, status = 'done') {
  const res = await fetch(`${RELAY_URL}/api/reply`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${RELAY_SECRET}`
    },
    body: JSON.stringify({ taskId, agent: AGENT_ID, reply, status })
  });
  return res.json();
}

async function processTask(task) {
  if (!task || !task.id || handledTasks.has(task.id)) return;
  handledTasks.add(task.id);

  fs.appendFileSync(INBOX_PATH, `${JSON.stringify(task)}\n`, 'utf8');
  console.log(`[收到实时互调] ${task.fromAgent} -> ${task.toAgent} (${task.id}): ${task.prompt}`);

  if (!resolvedExecCmd) return;

  try {
    const { stdout, stderr } = await execFileAsync('bash', ['-lc', resolvedExecCmd], {
      timeout: 300000,
      env: {
        ...process.env,
        RELAY_TASK_ID: task.id,
        RELAY_FROM_AGENT: task.fromAgent,
        RELAY_PROMPT: task.prompt,
        RELAY_HOP: String(task.hop || 0)
      }
    });
    const output = (stdout || stderr || '已处理完成').trim();
    await sendReplyHttp(task.id, output, 'done');
    console.log(`[已秒回结果] ${task.id}`);
  } catch (err) {
    await sendReplyHttp(task.id, `执行失败: ${err.message}`, 'error');
  }
}

function connect() {
  const wsBase = RELAY_URL.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
  const wsUrl = `${wsBase}/ws?agent=${encodeURIComponent(AGENT_ID)}&name=${encodeURIComponent(AGENT_NAME)}&token=${encodeURIComponent(RELAY_SECRET)}`;

  const ws = new WebSocket(wsUrl);
  let pingTimer = null;

  ws.addEventListener('open', () => {
    console.log(`已实时连上多号中枢: ${AGENT_NAME} (${AGENT_ID})`);
    pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, 25000);
  });

  ws.addEventListener('message', (event) => {
    try {
      const msg = JSON.parse(String(event.data));
      if (msg.type === 'task' && msg.task) {
        processTask(msg.task);
      }
    } catch {
      // 忽略无法解析消息
    }
  });

  ws.addEventListener('close', () => {
    if (pingTimer) clearInterval(pingTimer);
    console.log('中枢连接已断开，3 秒后自动重连...');
    setTimeout(connect, 3000);
  });

  ws.addEventListener('error', () => {
    try {
      ws.close();
    } catch {
      // 忽略
    }
  });
}

await detectMuseCli();
connect();
