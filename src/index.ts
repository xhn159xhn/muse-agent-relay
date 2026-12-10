import { AgentRoom, Env } from './room';
import { extractAuthToken, MCP_TOOLS, timingSafeEqual } from './protocol';
import { parseManagedBots } from './tg-router';
import { renderDashboardHtml } from './ui';

export { AgentRoom };

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Relay-Token',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    }
  });
}

function isAuthorized(request: Request, env: Env): boolean {
  const expected = (env.RELAY_SECRET || '').trim();
  if (!expected) return false;
  const provided = extractAuthToken(request);
  return timingSafeEqual(provided, expected);
}

async function handleMcpRequest(request: Request, stub: DurableObjectStub<AgentRoom>): Promise<Response> {
  let body: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    body = await request.json();
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }, 400);
  }

  const id = body.id ?? null;
  const method = body.method || '';

  if (method === 'initialize') {
    return json({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'muse-agent-relay', version: '1.0.0' },
        capabilities: { tools: {} }
      }
    });
  }

  if (method === 'notifications/initialized') {
    return new Response(null, { status: 204 });
  }

  if (method === 'tools/list') {
    return json({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
  }

  if (method === 'tools/call') {
    const toolName = String(body.params?.name || '');
    const args = (body.params?.arguments || {}) as Record<string, unknown>;

    try {
      let result: unknown;
      if (toolName === 'list_agents') {
        result = await stub.listAgents();
      } else if (toolName === 'call_agent') {
        result = await stub.invokeAgent({
          from: String(args.from || 'unknown'),
          to: String(args.to || ''),
          prompt: String(args.prompt || ''),
          waitMs: args.waitMs !== undefined ? Number(args.waitMs) : 20000,
          hop: args.hop !== undefined ? Number(args.hop) : 0
        });
      } else if (toolName === 'poll_tasks') {
        result = await stub.pollTasks(String(args.agent || ''));
      } else if (toolName === 'reply_task') {
        result = await stub.replyTask(
          String(args.taskId || ''),
          String(args.agent || ''),
          String(args.reply || ''),
          args.status === 'error' ? 'error' : 'done'
        );
      } else {
        return json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${toolName}` } }, 404);
      }

      return json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
        }
      });
    } catch (err) {
      return json({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }]
        }
      });
    }
  }

  return json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return json({ ok: true });
    }

    const url = new URL(request.url);

    if (url.pathname === '/' && request.method === 'GET') {
      return new Response(renderDashboardHtml(), {
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      });
    }

    if (url.pathname === '/health') {
      return json({ ok: true, service: 'muse-agent-relay' });
    }

    if (url.pathname.startsWith('/tg/webhook/') && request.method === 'POST') {
      const expectedSecret = (env.TG_WEBHOOK_SECRET || '').trim();
      const providedSecret = (request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '').trim();
      if (!expectedSecret || !timingSafeEqual(providedSecret, expectedSecret)) {
        return json({ ok: false, error: 'Unauthorized Telegram Webhook' }, 401);
      }
      const agentId = url.pathname.slice('/tg/webhook/'.length).trim().toLowerCase();
      let update: Record<string, unknown>;
      try {
        update = (await request.json()) as Record<string, unknown>;
      } catch {
        return json({ ok: false, error: 'Invalid JSON' }, 400);
      }
      const roomName = (url.searchParams.get('room') || env.DEFAULT_ROOM || 'muse-main').trim();
      const stub = env.AGENT_ROOM.getByName(roomName);
      const res = await stub.handleTelegramWebhook(agentId, update);
      return json(res, 200);
    }

    if (!isAuthorized(request, env)) {
      return json({ ok: false, error: 'Unauthorized: 缺少或无效的 RELAY_SECRET' }, 401);
    }

    const roomName = (url.searchParams.get('room') || env.DEFAULT_ROOM || 'muse-main').trim();
    const stub = env.AGENT_ROOM.getByName(roomName);

    if (url.pathname === '/ws') {
      return stub.fetch(request);
    }

    if (url.pathname === '/mcp' && request.method === 'POST') {
      return handleMcpRequest(request, stub);
    }

    if (url.pathname === '/api/state' && request.method === 'GET') {
      const [agents, tasks] = await Promise.all([stub.listAgents(), stub.listRecentTasks(30)]);
      return json({ ok: true, agents, tasks });
    }

    if (url.pathname === '/api/agents' && request.method === 'GET') {
      return json({ ok: true, agents: await stub.listAgents() });
    }

    if (url.pathname === '/api/tg/managed' && request.method === 'GET') {
      const bots = parseManagedBots(env.TG_MANAGED_BOTS_JSON).map((b) => ({
        agentId: b.agentId,
        username: b.username,
        displayName: b.displayName,
        aliases: b.aliases
      }));
      return json({ ok: true, bots });
    }

    if (url.pathname === '/api/tg/set-avatar' && request.method === 'POST') {
      let incoming: FormData;
      try {
        incoming = await request.formData();
      } catch {
        return json({ ok: false, error: '请使用 multipart/form-data 上传 agent 与 photo 文件' }, 400);
      }

      const agentId = String(incoming.get('agent') || '').trim().toLowerCase();
      const photoEntry = incoming.get('photo');
      if (!agentId || !(photoEntry instanceof File)) {
        return json({ ok: false, error: '缺少必填字段 agent 或 photo 文件' }, 400);
      }

      const bots = parseManagedBots(env.TG_MANAGED_BOTS_JSON);
      const bot = bots.find((b) => b.agentId === agentId);
      if (!bot) {
        return json({ ok: false, error: `未在中枢托管机器人列表中找到: ${agentId}` }, 404);
      }

      const bytes = await photoEntry.arrayBuffer();
      const mime = photoEntry.type || (photoEntry.name.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg');
      const filename = mime === 'image/png' ? 'avatar.png' : 'avatar.jpg';

      const tgForm = new FormData();
      tgForm.append('photo', JSON.stringify({ type: 'static', photo: 'attach://avatar' }));
      tgForm.append('avatar', new Blob([bytes], { type: mime }), filename);

      const tgRes = await fetch(`https://api.telegram.org/bot${bot.token}/setMyProfilePhoto`, {
        method: 'POST',
        body: tgForm
      });
      const tgData = (await tgRes.json()) as { ok?: boolean; description?: string };
      if (!tgRes.ok || !tgData.ok) {
        return json({ ok: false, error: `Telegram 更换头像失败: ${tgData.description || tgRes.status}` }, 502);
      }
      return json({ ok: true, agentId: bot.agentId, username: bot.username });
    }

    if (url.pathname === '/api/register' && request.method === 'POST') {
      const body = (await request.json()) as { id?: string; name?: string; capabilities?: string };
      const agent = await stub.registerAgent(body.id || '', body.name || '', body.capabilities || '');
      return json({ ok: true, agent });
    }

    if (url.pathname === '/api/invoke' && request.method === 'POST') {
      const body = (await request.json()) as {
        from?: string;
        to?: string;
        prompt?: string;
        waitMs?: number;
        hop?: number;
      };
      const res = await stub.invokeAgent({
        from: body.from || 'user',
        to: body.to || '',
        prompt: body.prompt || '',
        waitMs: body.waitMs,
        hop: body.hop
      });
      return json(res, res.ok ? 200 : 400);
    }

    if (url.pathname === '/api/poll' && request.method === 'GET') {
      const agent = url.searchParams.get('agent') || '';
      const tasks = await stub.pollTasks(agent);
      return json({ ok: true, tasks });
    }

    if (url.pathname === '/api/reply' && request.method === 'POST') {
      const body = (await request.json()) as {
        taskId?: string;
        agent?: string;
        reply?: string;
        status?: 'done' | 'error';
      };
      const res = await stub.replyTask(
        body.taskId || '',
        body.agent || '',
        body.reply || '',
        body.status === 'error' ? 'error' : 'done'
      );
      return json(res, res.ok ? 200 : 400);
    }

    if (url.pathname.startsWith('/api/tasks/') && request.method === 'GET') {
      const taskId = url.pathname.slice('/api/tasks/'.length);
      const task = await stub.getTask(taskId);
      if (!task) return json({ ok: false, error: '任务不存在' }, 404);
      return json({ ok: true, task });
    }

    return json({ ok: false, error: 'Not Found' }, 404);
  }
};
