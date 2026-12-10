import { DurableObject } from 'cloudflare:workers';
import { AgentInfo, normalizeAgentId, TaskRecord, validateHop } from './protocol';

export interface Env {
  AGENT_ROOM: DurableObjectNamespace<AgentRoom>;
  RELAY_SECRET?: string;
  TG_LIVE_BOT_TOKEN?: string;
  TG_LIVE_CHAT_ID?: string;
  MAX_HOPS?: string;
  DEFAULT_ROOM?: string;
}

interface PendingWaiter {
  resolve: (task: TaskRecord) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class AgentRoom extends DurableObject<Env> {
  private waiters = new Map<string, PendingWaiter[]>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS agents (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          capabilities TEXT NOT NULL DEFAULT '',
          last_seen INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY,
          from_agent TEXT NOT NULL,
          to_agent TEXT NOT NULL,
          prompt TEXT NOT NULL,
          status TEXT NOT NULL,
          reply TEXT NOT NULL DEFAULT '',
          hop INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tasks_to_status ON tasks(to_agent, status, created_at);
      `);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const agentId = normalizeAgentId(url.searchParams.get('agent') || '');
      const displayName = (url.searchParams.get('name') || agentId || 'monitor').trim();
      const capabilities = (url.searchParams.get('capabilities') || '').trim();
      const tag = agentId || 'monitor';

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [tag]);

      if (agentId) {
        this.upsertAgent(agentId, displayName, capabilities);
        this.broadcastToMonitors({ type: 'agents', agents: this.listAgentsInternal() });
        const pending = this.getPendingTasksInternal(agentId);
        for (const task of pending) {
          server.send(JSON.stringify({ type: 'task', task }));
        }
      } else {
        server.send(
          JSON.stringify({
            type: 'snapshot',
            agents: this.listAgentsInternal(),
            tasks: this.listRecentTasksInternal(30)
          })
        );
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('AgentRoom Ready', { status: 200 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(message);
    } catch {
      return;
    }

    const type = String(payload.type || '');
    if (type === 'ping') {
      const tags = this.ctx.getTags(ws);
      const agentId = tags[0];
      if (agentId && agentId !== 'monitor') {
        this.touchAgent(agentId);
      }
      ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      return;
    }

    if (type === 'reply') {
      const taskId = String(payload.taskId || '');
      const agent = normalizeAgentId(String(payload.agent || this.ctx.getTags(ws)[0] || ''));
      const reply = String(payload.reply || '');
      const status = payload.status === 'error' ? 'error' : 'done';
      if (taskId && agent) {
        await this.replyTask(taskId, agent, reply, status);
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // 忽略关闭异常
    }
    this.broadcastToMonitors({ type: 'agents', agents: this.listAgentsInternal() });
  }

  async registerAgent(id: string, name: string, capabilities = ''): Promise<AgentInfo> {
    const cleanId = normalizeAgentId(id);
    if (!cleanId) throw new Error('无效的 Agent 代号');
    this.upsertAgent(cleanId, name || cleanId, capabilities);
    this.broadcastToMonitors({ type: 'agents', agents: this.listAgentsInternal() });
    return this.listAgentsInternal().find((a) => a.id === cleanId)!;
  }

  async listAgents(): Promise<AgentInfo[]> {
    return this.listAgentsInternal();
  }

  async listRecentTasks(limit = 30): Promise<TaskRecord[]> {
    return this.listRecentTasksInternal(limit);
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<Record<string, unknown>>(
        `SELECT id, from_agent, to_agent, prompt, status, reply, hop, created_at, updated_at
         FROM tasks WHERE id = ?`,
        taskId
      )
      .toArray();
    return rows.length > 0 ? this.mapTaskRow(rows[0]) : null;
  }

  async pollTasks(agentId: string): Promise<TaskRecord[]> {
    const cleanId = normalizeAgentId(agentId);
    if (!cleanId) return [];
    this.touchAgent(cleanId);
    return this.getPendingTasksInternal(cleanId);
  }

  async invokeAgent(params: {
    from: string;
    to: string;
    prompt: string;
    waitMs?: number;
    hop?: number;
  }): Promise<{ ok: boolean; task?: TaskRecord; error?: string }> {
    const fromAgent = normalizeAgentId(params.from || 'user');
    const toAgent = normalizeAgentId(params.to || '');
    const prompt = String(params.prompt || '').trim();
    const hop = Number(params.hop ?? 0);
    const maxHops = Math.max(1, Number(this.env.MAX_HOPS || 6));

    if (!toAgent || !prompt) {
      return { ok: false, error: 'to 和 prompt 均为必填项' };
    }

    const hopCheck = validateHop(hop, maxHops);
    if (!hopCheck.ok) {
      return { ok: false, error: hopCheck.error };
    }

    const now = Date.now();
    const taskId = `t_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    this.ctx.storage.sql.exec(
      `INSERT INTO tasks (id, from_agent, to_agent, prompt, status, reply, hop, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', '', ?, ?, ?)`,
      taskId,
      fromAgent,
      toAgent,
      prompt,
      hop,
      now,
      now
    );

    const task: TaskRecord = {
      id: taskId,
      fromAgent,
      toAgent,
      prompt,
      status: 'pending',
      reply: '',
      hop,
      createdAt: now,
      updatedAt: now
    };

    // 毫秒级推送给在线的目标 Agent WebSocket
    const targetSockets = this.ctx.getWebSockets(toAgent);
    for (const sock of targetSockets) {
      try {
        sock.send(JSON.stringify({ type: 'task', task }));
      } catch {
        // 忽略失效连接
      }
    }

    this.broadcastToMonitors({ type: 'task_created', task });
    if (fromAgent !== 'tg_gateway') {
      this.notifyTelegramLive(`[实时互调] ${fromAgent} -> ${toAgent}\n${prompt.slice(0, 300)}`);
    }

    const waitMs = Math.min(25000, Math.max(0, Number(params.waitMs ?? 20000)));
    if (waitMs === 0) {
      return { ok: true, task };
    }

    const completed = await this.waitForTask(taskId, waitMs);
    return { ok: true, task: completed || task };
  }

  async replyTask(
    taskId: string,
    agent: string,
    reply: string,
    status: 'done' | 'error' = 'done'
  ): Promise<{ ok: boolean; task?: TaskRecord; error?: string }> {
    const existing = await this.getTask(taskId);
    if (!existing) {
      return { ok: false, error: `任务不存在: ${taskId}` };
    }

    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE tasks SET status = ?, reply = ?, updated_at = ? WHERE id = ?`,
      status,
      reply,
      now,
      taskId
    );

    const updated: TaskRecord = {
      ...existing,
      status,
      reply,
      updatedAt: now
    };

    const cleanAgent = normalizeAgentId(agent);
    if (cleanAgent) {
      this.touchAgent(cleanAgent);
    }

    // 唤醒所有正在同步等待该任务的调用方
    const list = this.waiters.get(taskId);
    if (list) {
      this.waiters.delete(taskId);
      for (const w of list) {
        clearTimeout(w.timer);
        w.resolve(updated);
      }
    }

    // 也通知原始调用方的 WebSocket
    for (const sock of this.ctx.getWebSockets(existing.fromAgent)) {
      try {
        sock.send(JSON.stringify({ type: 'task_replied', task: updated }));
      } catch {
        // 忽略
      }
    }

    this.broadcastToMonitors({ type: 'task_replied', task: updated });
    if (updated.fromAgent !== 'tg_gateway') {
      const preview = reply.length > 500 ? `${reply.slice(0, 500)}...` : reply;
      this.notifyTelegramLive(`[回传结果] ${updated.toAgent} -> ${updated.fromAgent}\n${preview}`);
    }

    return { ok: true, task: updated };
  }

  private waitForTask(taskId: string, timeoutMs: number): Promise<TaskRecord | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const list = this.waiters.get(taskId) || [];
        const rest = list.filter((item) => item.resolve !== done);
        if (rest.length > 0) {
          this.waiters.set(taskId, rest);
        } else {
          this.waiters.delete(taskId);
        }
        resolve(null);
      }, timeoutMs);

      const done = (task: TaskRecord) => resolve(task);
      const existing = this.waiters.get(taskId) || [];
      existing.push({ resolve: done, timer });
      this.waiters.set(taskId, existing);
    });
  }

  private upsertAgent(id: string, name: string, capabilities: string): void {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO agents (id, name, capabilities, last_seen)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, capabilities = excluded.capabilities, last_seen = excluded.last_seen`,
      id,
      name,
      capabilities,
      now
    );
  }

  private touchAgent(id: string): void {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO agents (id, name, capabilities, last_seen)
       VALUES (?, ?, '', ?)
       ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen`,
      id,
      id,
      now
    );
  }

  private listAgentsInternal(): AgentInfo[] {
    const now = Date.now();
    const rows = this.ctx.storage.sql
      .exec<Record<string, unknown>>(
        `SELECT id, name, capabilities, last_seen FROM agents ORDER BY id ASC`
      )
      .toArray();

    return rows.map((r) => {
      const id = String(r.id);
      const lastSeen = Number(r.last_seen || 0);
      const hasWs = this.ctx.getWebSockets(id).length > 0;
      const recentlyPolled = now - lastSeen < 90_000;
      return {
        id,
        name: String(r.name),
        capabilities: String(r.capabilities || ''),
        lastSeen,
        online: hasWs || recentlyPolled
      };
    });
  }

  private getPendingTasksInternal(toAgent: string): TaskRecord[] {
    const rows = this.ctx.storage.sql
      .exec<Record<string, unknown>>(
        `SELECT id, from_agent, to_agent, prompt, status, reply, hop, created_at, updated_at
         FROM tasks WHERE to_agent = ? AND status = 'pending' ORDER BY created_at ASC LIMIT 20`,
        toAgent
      )
      .toArray();
    return rows.map((r) => this.mapTaskRow(r));
  }

  private listRecentTasksInternal(limit: number): TaskRecord[] {
    const safeLimit = Math.min(100, Math.max(1, limit));
    const rows = this.ctx.storage.sql
      .exec<Record<string, unknown>>(
        `SELECT id, from_agent, to_agent, prompt, status, reply, hop, created_at, updated_at
         FROM tasks ORDER BY created_at DESC LIMIT ?`,
        safeLimit
      )
      .toArray();
    return rows.map((r) => this.mapTaskRow(r));
  }

  private mapTaskRow(r: Record<string, unknown>): TaskRecord {
    return {
      id: String(r.id),
      fromAgent: String(r.from_agent),
      toAgent: String(r.to_agent),
      prompt: String(r.prompt),
      status: (r.status === 'done' || r.status === 'error' ? r.status : 'pending') as TaskRecord['status'],
      reply: String(r.reply || ''),
      hop: Number(r.hop || 0),
      createdAt: Number(r.created_at || 0),
      updatedAt: Number(r.updated_at || 0)
    };
  }

  private broadcastToMonitors(event: Record<string, unknown>): void {
    const text = JSON.stringify(event);
    for (const sock of this.ctx.getWebSockets('monitor')) {
      try {
        sock.send(text);
      } catch {
        // 忽略
      }
    }
  }

  private notifyTelegramLive(text: string): void {
    const token = this.env.TG_LIVE_BOT_TOKEN;
    const chatId = this.env.TG_LIVE_CHAT_ID;
    if (!token || !chatId) return;

    this.ctx.waitUntil(
      fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          disable_web_page_preview: true
        })
      }).catch(() => {})
    );
  }
}
