#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { canonicalAgentId, loadRelayEnv } from './relay-config.mjs';

const cfg = loadRelayEnv();
const RELAY_URL = cfg.relayUrl;
const RELAY_SECRET = cfg.relaySecret;

const args = process.argv.slice(2);
let agentId = cfg.agentId || '';
let imgPath = '';

for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--agent' && args[i + 1]) {
    agentId = canonicalAgentId(args[++i]);
  } else if (!imgPath) {
    imgPath = args[i];
  }
}

if (!RELAY_URL || !RELAY_SECRET || !agentId || !imgPath) {
  console.error('用法: node client/relay-set-avatar.mjs [--agent pawa] <头像图片路径>（自动读取 ~/muse-relay.env）');
  process.exit(1);
}

if (!fs.existsSync(imgPath)) {
  console.error(`找不到图片文件: ${imgPath}`);
  process.exit(1);
}

const bytes = fs.readFileSync(imgPath);
const ext = path.extname(imgPath).toLowerCase();
const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
const filename = ext === '.png' ? 'avatar.png' : 'avatar.jpg';

const form = new FormData();
form.append('agent', agentId);
form.append('photo', new Blob([bytes], { type: mime }), filename);

const res = await fetch(`${RELAY_URL}/api/tg/set-avatar`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${RELAY_SECRET}`
  },
  body: form
});

const data = await res.json();
if (!res.ok || !data.ok) {
  console.error('通过中枢更换头像失败:', data.error || res.status);
  process.exit(1);
}

console.log(`AVATAR_UPDATED_OK: @${data.username || data.agentId}`);
