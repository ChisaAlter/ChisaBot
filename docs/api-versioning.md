# API 版本协商与弃用策略

ChisaBot 的 HTTP API 使用整数协议版本（当前 `API_VERSION = 1`）。服务端在 `/api/version` 返回
`apiVersion`、`minClientVersion` 与 `supportedApiVersions`，并在每个 `/api/*` 响应上带协商结果头。
客户端（网页、桌面端、浏览器扩展、Android、外部集成）应在请求里声明自己使用的版本，服务端据此
拒绝不兼容请求或标记弃用版本。

## 请求如何声明版本

三种来源，任选其一；同时出现多个来源时必须一致，否则返回 `400 version_conflict`。

| 来源 | 示例 | 说明 |
| --- | --- | --- |
| 请求头 | `X-ChisaBot-Api-Version: 1` | 推荐；所有客户端都容易设置 |
| 查询参数 | `GET /api/version?apiVersion=1` | 方便 curl / 调试 / 无法改头的集成 |
| `Accept` | `Accept: application/vnd.chisabot+json; version=1` | 也接受 `application/json; version=1`、`application/vnd.chisabot.v1+json` |

不声明版本时按当前版本（`API_VERSION`）处理，保持旧客户端可用。版本号必须是正整数；`0`、负数、
小数、非数字（如 `abc`）返回 `400 invalid_version`。

## 响应头

所有 `/api/*` 响应（包括错误响应）都带：

| 响应头 | 含义 |
| --- | --- |
| `X-ChisaBot-Api-Version` | 本次协商使用的版本（未声明时为服务端当前版本） |
| `X-ChisaBot-Min-Client-Version` | 服务端要求的最低客户端版本 |
| `X-ChisaBot-Supported-Api-Versions` | 服务端支持的版本列表，逗号分隔 |
| `Vary` | 包含 `X-ChisaBot-Api-Version, Accept`，避免缓存把不同版本的响应混用 |

## 错误

| 状态码 | `code` | 触发条件 |
| --- | --- | --- |
| `400` | `invalid_version` | 版本号格式非法（头、查询参数或 `Accept`） |
| `400` | `version_conflict` | 多个来源声明了不同版本 |
| `426` | `unsupported_version` | 请求的版本高于服务端当前版本，或不在支持列表内 |

错误响应体：

```json
{
  "error": "API version 2 is not supported; supported versions: 1.",
  "code": "unsupported_version",
  "apiVersion": 1,
  "supportedApiVersions": [1]
}
```

客户端收到 `426` 应提示升级客户端或改用 `X-ChisaBot-Supported-Api-Versions` 中的版本；收到 `400`
应修正请求，不要静默重试。

## 弃用策略

- 服务端通过 `supportedVersions` 明确列出仍可用的版本；新增不兼容行为时提升 `API_VERSION`，
  旧版本先进入 `deprecatedVersions`，再在 sunset 日期后从 `supportedVersions` 移除。
- 请求命中弃用版本时仍正常处理，但响应额外带：
  - `Deprecation: true`
  - `X-ChisaBot-Api-Version-Deprecated: true`
  - `Warning: 299 - "ChisaBot API v1 is deprecated; use v2"`
  - 若配置了 sunset 日期：`Sunset: <HTTP-date>`
- 移除版本后，请求该版本返回 `426 unsupported_version`，响应头仍给出当前支持列表。
- 客户端应记录 `Deprecation` / `Warning` 并尽快迁移；服务端不依赖客户端主动升级。

## 示例

```bash
# 声明版本
curl -H 'X-ChisaBot-Api-Version: 1' http://127.0.0.1:3001/api/version

# 查询参数
curl 'http://127.0.0.1:3001/api/version?apiVersion=1'

# Accept 协商
curl -H 'Accept: application/vnd.chisabot+json; version=1' http://127.0.0.1:3001/api/version

# 不支持的版本 → 426
curl -i -H 'X-ChisaBot-Api-Version: 2' http://127.0.0.1:3001/api/version
```

## 实现位置

- 共享协商逻辑与策略：`shared/api-version.ts`（`negotiateApiVersion`、`API_VERSION_POLICY`）
- 服务端中间件：`server/src/api-version.ts`（挂在 `/api/*`，见 `server/src/app.ts`）
- 版本信息：`server/src/build-info.ts`（`/api/version`）
- 测试：`server/tests/api-version-negotiation.test.ts`
