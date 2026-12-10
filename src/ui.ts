export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>多号实时中枢</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: "Segoe UI", "Microsoft YaHei", sans-serif; background: #0f172a; color: #f8fafc; min-height: 100vh; padding: 20px; }
    .wrap { max-width: 960px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 16px; }
    h1 { font-size: 18px; margin-bottom: 6px; }
    h2 { font-size: 14px; color: #94a3b8; margin-bottom: 10px; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    input, select, textarea, button { font-family: inherit; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; padding: 8px 12px; font-size: 13px; }
    textarea { width: 100%; min-height: 70px; resize: vertical; }
    button { background: #4f46e5; border-color: #4f46e5; cursor: pointer; font-weight: 600; }
    button:hover { background: #4338ca; }
    .agents { display: flex; gap: 10px; flex-wrap: wrap; }
    .pill { display: inline-flex; align-items: center; gap: 6px; background: #0f172a; border: 1px solid #334155; border-radius: 99px; padding: 6px 12px; font-size: 12.5px; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #64748b; }
    .dot.on { background: #22c55e; }
    .timeline { display: flex; flex-direction: column; gap: 10px; max-height: 460px; overflow-y: auto; }
    .item { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 12px; }
    .meta { font-size: 11.5px; color: #94a3b8; margin-bottom: 6px; display: flex; justify-content: space-between; }
    .prompt { font-size: 13px; white-space: pre-wrap; margin-bottom: 8px; }
    .reply { font-size: 13px; color: #a7f3d0; background: #064e3b33; border-left: 3px solid #10b981; padding: 8px 10px; border-radius: 6px; white-space: pre-wrap; }
    .status-pending { color: #f59e0b; }
    .status-done { color: #22c55e; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>多号实时中枢控制台</h1>
      <div class="row" style="margin-top:10px;">
        <input id="tokenInput" type="password" placeholder="输入你的 RELAY_SECRET 密钥" style="flex:1;min-width:220px;" />
        <button id="connectBtn">连接中枢</button>
      </div>
    </div>

    <div class="card">
      <h2>在线成员</h2>
      <div id="agentsBox" class="agents"><span style="color:#64748b;font-size:12px;">请先输入密钥连接</span></div>
    </div>

    <div class="card">
      <h2>直接发起实时调用</h2>
      <div class="row" style="margin-bottom:8px;">
        <input id="fromInput" value="master" placeholder="发送方" style="width:130px;" />
        <span>→</span>
        <input id="toInput" value="leisai" placeholder="目标代号 (leisai / mkm / antigravity)" style="flex:1;min-width:160px;" />
        <button id="sendBtn">发送并等待回复</button>
      </div>
      <textarea id="promptInput" placeholder="输入要直接发给目标成员的任务..."></textarea>
    </div>

    <div class="card">
      <h2>实时互调记录</h2>
      <div id="timeline" class="timeline"></div>
    </div>
  </div>
  <script>
    const tokenInput = document.getElementById('tokenInput');
    const agentsBox = document.getElementById('agentsBox');
    const timeline = document.getElementById('timeline');
    tokenInput.value = localStorage.getItem('relay_token') || '';
    let ws = null;

    function esc(s) { return String(s || '').replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])); }
    function renderAgents(list) {
      if (!list || !list.length) { agentsBox.innerHTML = '<span style="color:#64748b;font-size:12px;">暂无已注册成员</span>'; return; }
      agentsBox.innerHTML = list.map(a => '<span class="pill"><span class="dot ' + (a.online ? 'on' : '') + '"></span>' + esc(a.name) + ' (' + esc(a.id) + ')</span>').join('');
    }
    function renderTasks(list) {
      timeline.innerHTML = (list || []).map(t => {
        const cls = t.status === 'done' ? 'status-done' : 'status-pending';
        const replyHtml = t.reply ? '<div class="reply">' + esc(t.reply) + '</div>' : '';
        return '<div class="item"><div class="meta"><span>' + esc(t.fromAgent) + ' → ' + esc(t.toAgent) + '</span><span class="' + cls + '">' + esc(t.status) + '</span></div><div class="prompt">' + esc(t.prompt) + '</div>' + replyHtml + '</div>';
      }).join('');
    }
    async function refreshAll() {
      const token = tokenInput.value.trim();
      if (!token) return;
      const res = await fetch('/api/state', { headers: { Authorization: 'Bearer ' + token } });
      if (!res.ok) { alert('密钥错误或连接失败'); return; }
      const data = await res.json();
      renderAgents(data.agents);
      renderTasks(data.tasks);
    }
    function connectWs() {
      const token = tokenInput.value.trim();
      if (!token) return;
      localStorage.setItem('relay_token', token);
      if (ws) ws.close();
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(proto + '//' + location.host + '/ws?token=' + encodeURIComponent(token));
      ws.onmessage = () => refreshAll();
      refreshAll();
    }
    document.getElementById('connectBtn').onclick = connectWs;
    document.getElementById('sendBtn').onclick = async () => {
      const token = tokenInput.value.trim();
      const from = document.getElementById('fromInput').value.trim() || 'master';
      const to = document.getElementById('toInput').value.trim();
      const prompt = document.getElementById('promptInput').value.trim();
      if (!token || !to || !prompt) return;
      document.getElementById('promptInput').value = '';
      await fetch('/api/invoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ from, to, prompt, waitMs: 20000 })
      });
      refreshAll();
    };
    if (tokenInput.value) connectWs();
  </script>
</body>
</html>`;
}
