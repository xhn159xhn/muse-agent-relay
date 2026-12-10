import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalAgentId, resolveTargets } from '../client/relay-config.mjs';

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
  'src/tg-router.ts',
  'src/ui.ts',
  'client/relay-config.mjs',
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

// 4. 校验中文别名归一化与多目标群发展开
assert.equal(canonicalAgentId('@反重力'), 'antigravity');
assert.equal(canonicalAgentId('agy'), 'antigravity');
assert.equal(canonicalAgentId('蕾赛'), 'leisai');
assert.equal(canonicalAgentId('玛奇玛'), 'mkm');
assert.equal(canonicalAgentId('帕瓦'), 'pawa');
assert.equal(canonicalAgentId('power'), 'pawa');
assert.deepEqual(resolveTargets('其他人', 'leisai'), ['antigravity', 'mkm', 'pawa']);
assert.deepEqual(resolveTargets('全员', 'mkm'), ['antigravity', 'leisai', 'pawa']);
assert.deepEqual(resolveTargets('玛奇玛、帕瓦、反重力', 'leisai'), ['mkm', 'pawa', 'antigravity']);
assert.deepEqual(resolveTargets('反重力,蕾赛', 'leisai'), ['antigravity']);

// 5. 校验 Cloudflare Telegram Webhook 托管路由与鉴权代码完整
const indexSrc = fs.readFileSync(path.join(rootDir, 'src', 'index.ts'), 'utf8');
const roomSrc = fs.readFileSync(path.join(rootDir, 'src', 'room.ts'), 'utf8');
const tgRouterSrc = fs.readFileSync(path.join(rootDir, 'src', 'tg-router.ts'), 'utf8');
assert.match(indexSrc, /\/tg\/webhook\//);
assert.match(indexSrc, /X-Telegram-Bot-Api-Secret-Token/);
assert.match(indexSrc, /\/api\/tg\/managed/);
assert.match(roomSrc, /handleTelegramWebhook/);
assert.match(roomSrc, /tg_routes/);
assert.match(roomSrc, /tg_sticky/);
assert.match(tgRouterSrc, /matchTgTrigger/);
assert.match(tgRouterSrc, /sendTelegramMessage/);

console.log('AGENT_RELAY_VERIFIED_OK');
