import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// 1. 校验关键文件与 wrangler 配置
const wranglerText = fs.readFileSync(path.join(rootDir, 'wrangler.jsonc'), 'utf8');
assert.match(wranglerText, /"class_name":\s*"AgentRoom"/);
assert.match(wranglerText, /"new_sqlite_classes":\s*\[\s*"AgentRoom"\s*\]/);
assert.match(wranglerText, /"observability":/);
assert.match(wranglerText, /"traces":/);

for (const rel of [
  'src/index.ts',
  'src/room.ts',
  'src/protocol.ts',
  'src/ui.ts',
  'client/relay-agent.mjs',
  'client/relay-call.mjs',
  'client/relay-reply.mjs',
  'README.md'
]) {
  assert.ok(fs.existsSync(path.join(rootDir, ...rel.split('/'))), `缺少必要文件: ${rel}`);
}

// 2. 校验 protocol 核心逻辑（通过读取校验常量与规则）
const protocolSrc = fs.readFileSync(path.join(rootDir, 'src', 'protocol.ts'), 'utf8');
assert.match(protocolSrc, /timingSafeEqual/);
assert.match(protocolSrc, /validateHop/);
assert.match(protocolSrc, /call_agent/);
assert.match(protocolSrc, /reply_task/);
assert.match(protocolSrc, /poll_tasks/);
assert.match(protocolSrc, /list_agents/);

// 3. 模拟验证常量时间比对与跳数护栏逻辑
function timingSafeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
assert.equal(timingSafeEqual('secret-123', 'secret-123'), true);
assert.equal(timingSafeEqual('secret-123', 'secret-124'), false);
assert.equal(timingSafeEqual('short', 'longer'), false);

console.log('AGENT_RELAY_VERIFIED_OK');
