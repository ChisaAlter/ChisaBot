# 外部 API、MCP 与 CLI

ChisaBot 提供一套默认关闭的外部集成入口：带 scope 的 Bearer API 令牌、`/api/v1/*` REST/SSE API、`/api/mcp` MCP Streamable HTTP server，以及 `chisabot` CLI。所有外部调用都代表令牌所属账号，按令牌 scope 授权，受每令牌限流并写入审计日志。

> 默认关闭：未设置 `CHISABOT_EXTERNAL_API=1` 时，`/api/v1/*` 与 `/api/mcp` 返回 `404`（`code: "external_api_disabled"`）。设置页的令牌管理始终可用，方便提前准备令牌。本功能不改变现有内部 `/api/*` 接口。

## 1. 启用与配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `CHISABOT_EXTERNAL_API` | 关 | 设为 `1` / `true` 开启 `/api/v1/*` 与 `/api/mcp` |
| `CHISABOT_EXTERNAL_API_RATE_LIMIT_PER_MINUTE` | `120` | 每枚令牌每分钟请求上限；`0` 关闭令牌级限流（仍受全局 `/api/*` 限流约束） |

```bash
# .env
CHISABOT_EXTERNAL_API=1
CHISABOT_EXTERNAL_API_RATE_LIMIT_PER_MINUTE=120
```

重启服务端后生效。外部 API 与内部 API 共用同一个监听端口；公网部署请放在 HTTPS 反向代理之后，不要通过明文 HTTP 传输令牌。

## 2. 令牌与权限

在 **设置 → 连接 → 外部 API** 创建令牌，或使用已登录会话调用：

```http
POST /api/settings/api-tokens
Content-Type: application/json

{
  "name": "CI 脚本",
  "scopes": ["conversations:read", "conversations:write", "events:read"],
  "expiresInDays": 90
}
```

响应中的 `secret` 形如 `cbt_1a2b3c4d_<43 字符随机串>`，**只在创建时返回一次**。服务端只保存 SHA-256 哈希与可识别前缀，不保存明文；列表接口只返回前缀、scope、状态与时间。`expiresInDays` 可省略或设为 `null` 表示永不过期，最大 `3650` 天。

- `GET /api/settings/api-tokens`：列出当前账号的令牌（含 `enabled` 表示外部 API 是否开启）。
- `POST /api/settings/api-tokens`：创建令牌。
- `DELETE /api/settings/api-tokens/:id`（或 `POST /api/settings/api-tokens/:id/revoke`）：立即撤销。

### Scope

| Scope | 允许的操作 |
| --- | --- |
| `conversations:read` | 列出会话、读取会话与消息、导出会话 |
| `conversations:write` | 创建会话、发送消息 |
| `events:read` | 读取会话事件流（SSE）与事件历史 |
| `bots:read` | 列出当前账号可用的机器人 |

令牌只拥有所列 scope；缺少 scope 的请求返回 `403` 与 `code: "insufficient_scope"`。令牌代表创建者本人，无法访问其他账号的会话或机器人。

### 鉴权

所有 `/api/v1/*` 与 `/api/mcp` 请求都携带：

```http
Authorization: Bearer cbt_1a2b3c4d_...
```

缺失、格式错误、未知、已撤销或已过期的令牌返回 `401`（`code` 分别为 `missing_token`、`invalid_token`、`revoked_token`、`expired_token`）。令牌所属账号被删除或失去角色时返回 `401`（`token_owner_unavailable`）。

### 限流与审计

- 每枚令牌独立计数，响应带 `X-RateLimit-Limit`、`X-RateLimit-Remaining`；超限返回 `429`、`Retry-After` 与 `code: "rate_limited"`。
- 审计事件：`api_token.created`、`api_token.revoked`、`external_api.request`（含方法、路径、状态码、耗时、令牌 id 与前缀）、`external_api.auth_failed`、`external_api.rate_limited`。审计载荷不记录令牌明文或哈希。

## 3. REST / SSE API（`/api/v1`）

所有 JSON 响应使用 UTF-8；错误响应形如 `{ "error": "...", "code": "..." }`。

| 方法与路径 | Scope | 说明 |
| --- | --- | --- |
| `GET /api/v1/me` | 任意有效令牌 | 当前账号、令牌信息、scope 与端点地址 |
| `GET /api/v1/bots` | `bots:read` | 列出可用机器人 |
| `GET /api/v1/conversations` | `conversations:read` | 列出会话；支持 `limit`、`cursor`、`agentId`、`includeArchived=true` |
| `POST /api/v1/conversations` | `conversations:write` | 创建会话：`{ "agentId": "...", "threadId"?: "...", "name"?: "..." }` |
| `GET /api/v1/conversations/:threadId` | `conversations:read` | 读取会话元数据与消息；支持 `limit`（默认 200，最大 500） |
| `GET /api/v1/conversations/:threadId/export` | `conversations:read` | 导出完整会话 JSON（`Content-Disposition: attachment`） |
| `POST /api/v1/conversations/:threadId/messages` | `conversations:write` | 发送消息：`{ "text": "...", "agentId"?: "...", "messageId"?: "..." }` |
| `GET /api/v1/conversations/:threadId/events` | `events:read` | SSE 事件流；`?commandId=...` 订阅某次运行，省略则订阅会话实时事件；支持 `Last-Event-ID` 断线重放 |

### 示例

```bash
BASE=http://localhost:3001
TOKEN=cbt_1a2b3c4d_...

# 当前令牌
curl -s "$BASE/api/v1/me" -H "Authorization: Bearer $TOKEN"

# 列出机器人与会话
curl -s "$BASE/api/v1/bots" -H "Authorization: Bearer $TOKEN"
curl -s "$BASE/api/v1/conversations?limit=20" -H "Authorization: Bearer $TOKEN"

# 创建会话
curl -s -X POST "$BASE/api/v1/conversations" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"agentId":"<botId>","name":"脚本会话"}'

# 发送消息（threadId 不存在时提供 agentId 会自动创建会话）
curl -s -X POST "$BASE/api/v1/conversations/ext-demo/messages" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"agentId":"<botId>","text":"你好"}'
# => 202 {"accepted":true,"threadId":"ext-demo","commandId":"...","runId":"...","status":"accepted"}

# 订阅这次运行的事件流（SSE）
curl -N "$BASE/api/v1/conversations/ext-demo/events?commandId=<commandId>" \
  -H "Authorization: Bearer $TOKEN" -H "Accept: text/event-stream"

# 导出会话
curl -s "$BASE/api/v1/conversations/ext-demo/export" \
  -H "Authorization: Bearer $TOKEN" -o conversation.json
```

SSE 事件为 AG-UI 事件 JSON（`RUN_STARTED`、`TEXT_MESSAGE_CONTENT`、`RUN_FINISHED` 等），每条带 `id:` 游标；断线重连时携带 `Last-Event-ID` 头或 `?lastEventId=` 可补齐遗漏事件，游标过期时返回 `chisabot.resync_required`。

## 4. MCP Streamable HTTP server（`/api/mcp`）

`/api/mcp` 使用与 REST 相同的 Bearer 令牌、scope、限流与审计。采用无状态 Streamable HTTP（JSON 响应），无需会话 ID；`GET`/`DELETE` 返回 `405`，客户端通过 `POST` 发送 JSON-RPC。

MCP 客户端配置示例：

```json
{
  "mcpServers": {
    "chisabot": {
      "type": "http",
      "url": "http://localhost:3001/api/mcp",
      "headers": {
        "Authorization": "Bearer cbt_1a2b3c4d_..."
      }
    }
  }
}
```

暴露的工具：

| 工具 | 所需 Scope | 说明 |
| --- | --- | --- |
| `list_bots` | `bots:read` | 列出当前账号可用的机器人 |
| `list_conversations` | `conversations:read` | 列出会话（`limit`、`cursor`、`agentId`、`includeArchived`） |
| `get_conversation` | `conversations:read` | 读取会话与消息（`threadId`、`limit`） |
| `get_conversation_events` | `events:read` | 读取会话已存储的事件历史 |
| `create_conversation` | `conversations:write` | 创建会话（`agentId`、可选 `threadId`、`name`） |
| `send_message` | `conversations:write` | 发送消息；省略 `threadId` 时用 `agentId` 创建新会话 |

工具结果以 JSON 文本返回；缺少 scope 或业务错误时返回 `isError: true` 与可读错误码。

## 5. CLI（`chisabot`）

CLI 位于 `bin/chisabot`（包装 `scripts/chisabot.ts`），需要 Bun。可直接运行 `bun bin/chisabot.ts ...`，或在仓库根目录执行 `bun link` 后使用 `chisabot`。

```bash
# 登录：验证令牌并保存到 ~/.config/chisabot/cli.json（权限 0600）
bun bin/chisabot.ts login --url http://localhost:3001 --token cbt_...

# 查看当前令牌与端点
bun bin/chisabot.ts token show

# 环境自检：配置、/health、外部 API、令牌 scope、MCP 端点
bun bin/chisabot.ts doctor

# 机器人与会话
bun bin/chisabot.ts bots list
bun bin/chisabot.ts conversations list --limit 20
bun bin/chisabot.ts conversations get <threadId> --limit 50

# 发送消息（省略 --thread 时自动创建会话）
bun bin/chisabot.ts chat send --agent <botId> "帮我总结今天的待办"
bun bin/chisabot.ts chat send --thread <threadId> "继续"

# 跟踪事件流（默认打印文本增量，收到 RUN_FINISHED 后退出）
bun bin/chisabot.ts events tail --thread <threadId>
bun bin/chisabot.ts events tail --thread <threadId> --command <commandId> --json

# 退出 / 清除本地令牌
bun bin/chisabot.ts logout
```

环境变量：`CHISABOT_CLI_CONFIG` 覆盖配置文件路径；`CHISABOT_API_TOKEN` 与 `CHISABOT_URL` 可临时覆盖配置（适合 CI）。所有命令支持 `--json` 输出（`login`/`doctor` 除外，`token show` 支持）。

## 6. 安全说明

- **默认关闭**：不设置 `CHISABOT_EXTERNAL_API=1` 时外部端点不存在；令牌管理页会提示未启用。
- **最小权限**：按需勾选 scope；只读脚本不要授予 `conversations:write`。
- **哈希存储**：服务端只保存令牌 SHA-256 哈希与前缀；明文只在创建响应中出现一次，请立即保存到密钥管理器。
- **过期与撤销**：为长期脚本设置有效期；泄露后立即在设置页或 `DELETE /api/settings/api-tokens/:id` 撤销，已撤销令牌立即失效。
- **传输安全**：公网部署必须使用 HTTPS；不要把令牌放进 URL 查询参数或提交到仓库。
- **CLI 本地存储**：配置文件默认 `~/.config/chisabot/cli.json`，权限 `0600`；共享机器上建议改用 `CHISABOT_API_TOKEN` 环境变量并在用完后清除。
- **审计**：令牌生命周期与每次外部请求都会写入审计日志，可在管理后台「活动记录」按 `api_token.*` / `external_api.*` 筛选。
- **不提供 OpenAI 兼容层**：本版本只提供上述 REST/SSE、MCP 与 CLI 入口；OpenAI 兼容层留待后续版本。
