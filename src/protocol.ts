export interface AgentInfo {
  id: string;
  name: string;
  capabilities: string;
  lastSeen: number;
  online: boolean;
}

export interface TaskRecord {
  id: string;
  fromAgent: string;
  toAgent: string;
  prompt: string;
  status: 'pending' | 'done' | 'error';
  reply: string;
  hop: number;
  createdAt: number;
  updatedAt: number;
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function extractAuthToken(request: Request): string {
  const auth = request.headers.get('Authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const headerToken = request.headers.get('X-Relay-Token') || '';
  if (headerToken) return headerToken.trim();
  const url = new URL(request.url);
  return (url.searchParams.get('token') || '').trim();
}

export function normalizeAgentId(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_\-\u4e00-\u9fa5]/g, '');
}

export function validateHop(hop: number, maxHops: number): { ok: boolean; error?: string } {
  if (!Number.isFinite(hop) || hop < 0) {
    return { ok: false, error: '无效的跳数参数 hop' };
  }
  if (hop >= maxHops) {
    return { ok: false, error: `已达到最大互调轮次上限 (${maxHops})，自动中止以防无限循环烧额度` };
  }
  return { ok: true };
}

export const MCP_TOOLS = [
  {
    name: 'list_agents',
    description: '列出当前多号实时中枢中所有已注册的 Agent 成员及其在线状态。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'call_agent',
    description: '直接调用另一个 Agent 成员（例如 leisai、mkm、antigravity）执行任务，可同步等待结果或异步拿回任务 ID。',
    inputSchema: {
      type: 'object',
      required: ['from', 'to', 'prompt'],
      properties: {
        from: { type: 'string', description: '调用方代号，如 antigravity / leisai / mkm' },
        to: { type: 'string', description: '目标成员代号，如 leisai / mkm / antigravity' },
        prompt: { type: 'string', description: '要交给对方执行的明确任务内容' },
        waitMs: { type: 'number', description: '同步等待回复的毫秒数，默认 20000，设 0 表示立即异步返回' },
        hop: { type: 'number', description: '当前调用链跳数，默认 0，防无限互调' }
      }
    }
  },
  {
    name: 'poll_tasks',
    description: '拉取分配给指定 Agent 成员且尚未完成的待办任务列表。',
    inputSchema: {
      type: 'object',
      required: ['agent'],
      properties: {
        agent: { type: 'string', description: '自己的代号，如 leisai / mkm / antigravity' }
      }
    }
  },
  {
    name: 'reply_task',
    description: '提交指定任务的执行结果，瞬间唤醒等待中的调用方并同步直播到 Telegram 群。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'agent', 'reply'],
      properties: {
        taskId: { type: 'string', description: '任务 ID' },
        agent: { type: 'string', description: '回复方代号' },
        reply: { type: 'string', description: '任务执行结果正文' },
        status: { type: 'string', enum: ['done', 'error'], description: '默认 done' }
      }
    }
  }
];
