import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_TEAM_MEMBERS = ['antigravity', 'leisai', 'mkm', 'pawa'];

const ALIAS_MAP = new Map([
  ['antigravity', 'antigravity'],
  ['agy', 'antigravity'],
  ['反重力', 'antigravity'],
  ['主号', 'antigravity'],
  ['本地', 'antigravity'],
  ['antigravity_2004_bot', 'antigravity'],
  ['leisai', 'leisai'],
  ['reze', 'leisai'],
  ['蕾赛', 'leisai'],
  ['leisai_01_bot', 'leisai'],
  ['mkm', 'mkm'],
  ['makima', 'mkm'],
  ['玛奇玛', 'mkm'],
  ['mkm_02_bot', 'mkm'],
  ['pawa', 'pawa'],
  ['power', 'pawa'],
  ['帕瓦', 'pawa'],
  ['pawa_03_bot', 'pawa']
]);

const GROUP_WORDS = new Set([
  'all',
  'others',
  'everyone',
  '全员',
  '所有人',
  '大家',
  '他俩',
  '她俩',
  '他们',
  '她们',
  '其他人',
  '其他几个',
  '另外两个',
  '另外两位',
  '另外三个',
  '另外三位'
]);

function parseEnvFile(filePath) {
  const result = {};
  if (!filePath || !fs.existsSync(filePath)) return result;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
      const idx = cleaned.indexOf('=');
      if (idx <= 0) continue;
      const key = cleaned.slice(0, idx).trim();
      let val = cleaned.slice(idx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      result[key] = val;
    }
  } catch {
    // 忽略读取异常
  }
  return result;
}

export function loadRelayEnv(extraPaths = []) {
  const home = os.homedir();
  const candidates = [
    ...extraPaths,
    path.join(REPO_ROOT, '.env.local'),
    path.join(home, '.muse-relay.env'),
    path.join(home, 'muse-relay.env')
  ];

  const merged = {};
  for (const file of candidates) {
    Object.assign(merged, parseEnvFile(file));
  }

  const pick = (key, fallback = '') => {
    const fromProcess = (process.env[key] || '').trim();
    if (fromProcess) return fromProcess;
    return String(merged[key] || fallback).trim();
  };

  const agentId = canonicalAgentId(
    pick('RELAY_AGENT_ID') || pick('MUSE_AGENT_ID') || pick('MUSE_DISPLAY_NAME')
  );

  return {
    relayUrl: pick('RELAY_URL').replace(/\/+$/, ''),
    relaySecret: pick('RELAY_SECRET'),
    agentId,
    agentName: pick('RELAY_AGENT_NAME') || pick('MUSE_DISPLAY_NAME') || agentId
  };
}

export function canonicalAgentId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
  if (!cleaned) return '';
  if (ALIAS_MAP.has(cleaned)) {
    return ALIAS_MAP.get(cleaned);
  }
  return cleaned.replace(/[^a-z0-9_\-\u4e00-\u9fa5]/g, '');
}

export function resolveTargets(rawTo, fromId = '', teamMembers = DEFAULT_TEAM_MEMBERS) {
  const selfId = canonicalAgentId(fromId);
  const tokens = String(rawTo || '')
    .split(/[,，、;；+/|\s]+/)
    .map((s) => s.trim().replace(/^@+/, ''))
    .filter(Boolean);

  const out = [];
  const addUnique = (id) => {
    if (!id || id === selfId) return;
    if (!out.includes(id)) out.push(id);
  };

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (GROUP_WORDS.has(lower)) {
      for (const member of teamMembers) {
        addUnique(member);
      }
      continue;
    }
    addUnique(canonicalAgentId(tok));
  }

  return out;
}
