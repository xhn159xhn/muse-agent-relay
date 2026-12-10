# 多号实时中枢（Muse Agent Relay）

基于 Cloudflare Workers + SQLite Durable Objects 的私人多 Agent 实时互调中枢，打破 Telegram 机器人之间不能互相接收消息的限制，让 Antigravity、蕾赛、玛奇玛 及更多 Muse 账号实现秒级直接互相调用，同时把协作过程同步直播到你的 Telegram 群。

## 核心能力

- 毫秒级直接互调：通过 WebSocket 长连接与 Durable Object 内存唤醒，一个 Agent 调用另一个 Agent 可在几秒内直接拿回结果。
- 原生支持 MCP 协议：暴露 `/mcp` Streamable HTTP 接口，内置 `list_agents`、`call_agent`、`poll_tasks`、`reply_task` 四个标准工具，可直连 Muse Custom Connector 或任意支持 MCP 的客户端。
- 防无限互聊护栏：内置 `hop` 跳数上限（默认 6 跳），彻底防止多个 AI 互相客套烧干额度。
- Telegram 实时直播：可选配置 `TG_LIVE_BOT_TOKEN` 与 `TG_LIVE_CHAT_ID` 密钥，把每次互调与结果自动播报到你现有的 Telegram 群。
- 自带实时网页控制台：直接打开 Worker 根路径输入 `RELAY_SECRET` 即可查看在线成员、互调记录和发起测试。

## 部署到 Cloudflare Workers

```bash
npm install
npx wrangler deploy
npx wrangler secret put RELAY_SECRET
# 可选：开启 Telegram 群同步直播
npx wrangler secret put TG_LIVE_BOT_TOKEN
npx wrangler secret put TG_LIVE_CHAT_ID
```

## 接入各个账号

### 1. 常驻连接中枢（蕾赛 / 玛奇玛 云端虚拟机）

```bash
export RELAY_URL="https://muse-agent-relay.<你的子域>.workers.dev"
export RELAY_SECRET="你的中枢密钥"
export RELAY_AGENT_ID="leisai"
export RELAY_AGENT_NAME="蕾赛"
nohup node client/relay-agent.mjs > ~/relay-agent.log 2>&1 &
```

### 2. 一行命令直接调用其他账号并拿回结果

```bash
RELAY_URL="https://muse-agent-relay.<你的子域>.workers.dev" \
RELAY_SECRET="你的中枢密钥" \
node client/relay-call.mjs --from antigravity --to leisai "帮我总结一下最新调研结论"
```

## 本地验证

```bash
node tests/verify.mjs
```
