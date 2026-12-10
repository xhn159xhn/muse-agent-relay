import { DurableObject } from 'cloudflare:workers';
import { AgentInfo, normalizeAgentId, TaskRecord, validateHop } from './protocol';
import {
  isAuthorizedTgMessage,
  matchTgTrigger,
  parseCsvList,
  parseManagedBots,
  sendTelegramMessage,
  sendTelegramTyping
} from './tg-router';

export interface Env {
  AGENT_ROOM: DurableObjectNamespace<AgentRoom>;
  RELAY_SECRET?: string;
  TG_LIVE_BOT_TOKEN?: string;
  TG_LIVE_CHAT_ID?: string;
  TG_LIVE_REPLY?: string;
  TG_MANAGED_BOTS_JSON?: string;
  TG_WEBHOOK_SECRET?: string;
  TG_ALLOWED_CHATS?: string;
  TG_ALLOWED_USERS?: string;
  TG_STICKY_MINUTES?: string;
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
        CREATE TABLE IF NOT EXISTS tg_sticky (
          agent_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          sticky_until INTEGER NOT NULL,
          PRIMARY KEY (agent_id, chat_id)
        );
        CREATE TABLE IF NOT EXISTS tg_routes (
          task_id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          message_id INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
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
    if (updated.fromAgent !== 'tg_gateway' && this.env.TG_LIVE_REPLY === 'true') {
      const preview = reply.length > 500 ? `${reply.slice(0, 500)}...` : reply;
      this.notifyTelegramLive(`[回传结果] ${updated.toAgent} -> ${updated.fromAgent}\n${preview}`);
    }

    // 若此任务由 Cloudflare 托管 Telegram Webhook 创建，自动以目标机器人身份引用回复到群里
    const routeRows = this.ctx.storage.sql
      .exec<Record<string, unknown>>(
        `SELECT task_id, agent_id, chat_id, message_id FROM tg_routes WHERE task_id = ?`,
        taskId
      )
      .toArray();
    if (routeRows.length > 0) {
      const route = routeRows[0];
      this.ctx.storage.sql.exec(`DELETE FROM tg_routes WHERE task_id = ?`, taskId);
      const routeAgentId = String(route.agent_id || '');
      const routeChatId = String(route.chat_id || '');
      const routeMsgId = Number(route.message_id) || undefined;
      const bot = parseManagedBots(this.env.TG_MANAGED_BOTS_JSON).find((b) => b.agentId === routeAgentId);
      if (bot && routeChatId) {
        const finalText = (reply || '').trim() || `[${bot.displayName}] 已处理完成。`;
        this.ctx.waitUntil(sendTelegramMessage(bot.token, routeChatId, finalText, routeMsgId));
      }
    }

    return { ok: true, task: updated };
  }

  async handleTelegramWebhook(
    rawAgentId: string,
    update: Record<string, unknown>
  ): Promise<{ ok: boolean; handled: boolean; action?: string; taskId?: string }> {
    const agentId = normalizeAgentId(rawAgentId);
    const bot = parseManagedBots(this.env.TG_MANAGED_BOTS_JSON).find((b) => b.agentId === agentId);
    if (!bot) {
      return { ok: false, handled: false, action: 'unknown_bot' };
    }

    const msg = update.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg.text !== 'string') {
      return { ok: true, handled: false, action: 'ignored_non_text' };
    }

    const allowedChats = parseCsvList(this.env.TG_ALLOWED_CHATS);
    const allowedUsers = parseCsvList(this.env.TG_ALLOWED_USERS);
    if (!isAuthorizedTgMessage(msg, allowedChats, allowedUsers)) {
      return { ok: true, handled: false, action: 'unauthorized' };
    }

    const chatId = String((msg.chat as { id?: number | string }).id);
    const msgId = Number(msg.message_id) || undefined;
    const replyTo = msg.reply_to_message as { from?: { id?: number; username?: string; is_bot?: boolean } } | undefined;
    const replyFrom = replyTo?.from;
    const isReplyToSelf = Boolean(
      replyFrom &&
        ((bot.botId && replyFrom.id === bot.botId) ||
          (bot.username && replyFrom.username && replyFrom.username.toLowerCase() === bot.username.toLowerCase()))
    );
    const isReplyToOther = Boolean(replyFrom && replyFrom.is_bot && !isReplyToSelf);

    const stickyMinutes = Math.max(0, Number(this.env.TG_STICKY_MINUTES || 10));
    const stickyMs = stickyMinutes * 60 * 1000;
    const stickyRows = this.ctx.storage.sql
      .exec<Record<string, unknown>>(
        `SELECT sticky_until FROM tg_sticky WHERE agent_id = ? AND chat_id = ?`,
        bot.agentId,
        chatId
      )
      .toArray();
    const currentStickyUntil = stickyRows.length > 0 ? Number(stickyRows[0].sticky_until || 0) : 0;
    const stickyActive = stickyMs > 0 && Date.now() < currentStickyUntil;

    const matched = matchTgTrigger(msg.text, bot.username, bot.aliases, {
      isReplyToSelf,
      isReplyToOther,
      stickyActive
    });

    if (matched.stickyAction === 'activate' && stickyMs > 0) {
      const until = Date.now() + stickyMs;
      this.ctx.storage.sql.exec(
        `INSERT INTO tg_sticky (agent_id, chat_id, sticky_until) VALUES (?, ?, ?)
         ON CONFLICT(agent_id, chat_id) DO UPDATE SET sticky_until = excluded.sticky_until`,
        bot.agentId,
        chatId,
        until
      );
    } else if (matched.stickyAction === 'clear') {
      this.ctx.storage.sql.exec(
        `DELETE FROM tg_sticky WHERE agent_id = ? AND chat_id = ?`,
        bot.agentId,
        chatId
      );
    }

    if (!matched.matched) {
      return { ok: true, handled: false, action: 'not_matched' };
    }

    if (matched.command === 'status') {
      const agents = this.listAgentsInternal();
      const me = agents.find((a) => a.id === bot.agentId);
      const onlineText = me?.online ? '在线' : '待巡检唤醒';
      this.ctx.waitUntil(
        sendTelegramMessage(
          bot.token,
          chatId,
          `[${bot.displayName}] Cloudflare 云端托管在线 | 巡检状态: ${onlineText} | 别名: ${bot.aliases.join(', ')}`,
          msgId
        )
      );
      return { ok: true, handled: true, action: 'status' };
    }

    if (matched.command === 'stop') {
      this.ctx.waitUntil(
        sendTelegramMessage(bot.token, chatId, `[${bot.displayName}] 已退出连续对话锁定。`, msgId)
      );
      return { ok: true, handled: true, action: 'stop' };
    }

    if (matched.command === 'help') {
      this.ctx.waitUntil(
        sendTelegramMessage(
          bot.token,
          chatId,
          `[${bot.displayName}] 24小时云端托管用法：开头 @${bot.aliases[0]} 或直接回复我即可连续对话 ${stickyMinutes} 分钟；@别人 会自动安静；/status 查看状态；/stop 退出连续对话。`,
          msgId
        )
      );
      return { ok: true, handled: true, action: 'help' };
    }

    if (matched.command === 'task') {
      if (!matched.cleanText) {
        this.ctx.waitUntil(
          sendTelegramMessage(bot.token, chatId, `[${bot.displayName}] 在呢，直接说事就行。`, msgId)
        );
        return { ok: true, handled: true, action: 'empty_ping' };
      }

      this.ctx.waitUntil(sendTelegramTyping(bot.token, chatId));
      const inv = await this.invokeAgent({
        from: 'tg_gateway',
        to: bot.agentId,
        prompt: matched.cleanText,
        waitMs: 0,
        hop: 0
      });
      if (inv.ok && inv.task) {
        this.ctx.storage.sql.exec(
          `INSERT INTO tg_routes (task_id, agent_id, chat_id, message_id, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(task_id) DO UPDATE SET chat_id = excluded.chat_id, message_id = excluded.message_id`,
          inv.task.id,
          bot.agentId,
          chatId,
          msgId || 0,
          Date.now()
        );
        // 清理 24 小时以上的过期路由
        this.ctx.storage.sql.exec(`DELETE FROM tg_routes WHERE created_at < ?`, Date.now() - 24 * 3600 * 1000);
        return { ok: true, handled: true, action: 'queued', taskId: inv.task.id };
      }
      return { ok: false, handled: false, action: 'invoke_failed' };
    }

    return { ok: true, handled: false, action: 'noop' };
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
