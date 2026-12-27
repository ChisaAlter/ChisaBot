# 可观测性、日志与支持包

## 1. 结构化日志与请求 ID

服务端对每个 HTTP 请求输出一行 JSON 访问日志（`type: "http-access"`），包含 `requestId`、`method`、`path`（不含查询串）、`status`、`durationMs`。响应头带 `X-Request-Id`；客户端可传入合法 `X-Request-Id`（8–128 位 `[A-Za-z0-9._-]`）用于链路关联。

未捕获异常由统一错误处理输出 `type: "http-error"`（脱敏后的错误信息、请求 ID、方法、路径、状态码），并返回带 `requestId` 的 500 JSON。设置 `CHISABOT_ACCESS_LOG=off` 可关闭访问日志（错误日志仍保留）。

可选错误追踪 Webhook：设置 `CHISABOT_ERROR_WEBHOOK_URL=https://...` 后，每个 5xx 会异步 POST 一条脱敏 JSON（3 秒超时，不阻塞请求）。不要把带密钥的 URL 写进日志或提交到仓库。

## 2. Prometheus 指标

`GET /metrics` 返回 Prometheus 文本格式，需要管理员身份（网关模式下可用 `X-ChisaBot-Local-Caller` 从本机抓取；公网 nginx 已对 `/metrics` 返回 404）。包含：

- HTTP 请求计数 `chisabot_http_requests_total{method,status}`、错误计数 `chisabot_http_errors_total`，以及按路由的延迟直方图 `chisabot_http_request_duration_ms_bucket`（5 ms–30 s 分桶）、`_sum` / `_count` 与 p50/p90/p95/p99 分位 `chisabot_http_request_duration_ms_quantile`（动态路径段归一化为 `:id`）；
- 进程指标：`chisabot_process_uptime_seconds`、`chisabot_process_resident_memory_bytes`、`chisabot_process_heap_used_bytes` / `_heap_total_bytes`、`chisabot_process_external_memory_bytes`、`chisabot_process_cpu_seconds_total`、`chisabot_event_loop_lag_ms_max`；
- 运维预算事件 `chisabot_ops_events_total{code}` 与 SSE 活跃连接（`chisabot_sse_connections_active`）；
- 数据库指标：`chisabot_db_size_bytes`、`chisabot_db_table_size_bytes{table}`、`chisabot_db_table_rows{table}`（前 20 张表）、`chisabot_db_connections{state}`；
- 队列深度 `chisabot_queue_depth{queue}`（活跃 DSH 运行、活跃线程锁、待处理工具操作）；
- 最近 24 小时 LLM 用量：`chisabot_llm_requests_24h_total`、`chisabot_llm_tokens_24h_total{kind}`、`chisabot_llm_cache_hit_rate_24h`、`chisabot_llm_cost_usd_24h_estimate`。

`GET /api/admin/health` 同时返回 `runtime` 字段（数据库大小、队列深度、24 小时用量与估算成本）。部署侧的可观测性说明见 [deploy.md](../deploy.md) 第 6 节。

抓取示例（宿主机）：

```yaml
scrape_configs:
  - job_name: chisabot
    metrics_path: /metrics
    static_configs:
      - targets: ["127.0.0.1:3001"]
    # 网关模式需要 Local-Caller 头；建议通过本机反向代理注入或使用单用户 loopback 部署
```

## 3. 健康检查

- `GET /health/live`：liveness，仅表示进程存活，永远 200。
- `GET /health`：readiness，执行 2 秒超时的数据库 `SELECT 1`；成功 200，失败 503（`{"status":"degraded"}`）。Docker `HEALTHCHECK`、`host-monitor.sh` 与部署后烟雾均使用该端点。
- `GET /api/admin/health`：管理员聚合健康（数据库、Magpie、computer、DSH、assistant、错误预算），失败返回 503。

## 4. 日志轮转与外送

- 应用容器使用 Docker `json-file` 驱动，`max-size=20m`、`max-file=3`；网关与认证容器为 `10m × 3`。
- 更新器 `jobs/*.log` 保留最近 50 个且清理 30 天前文件；`audit.log` 超过 10 MB 时轮转为 `audit.log.1`。
- 需要长期留存时，将 Docker 日志外送到宿主机日志系统（如 journald/Vector/Fluent Bit/Loki），或配置 Docker `syslog`/`gelf` 驱动；不要把含密钥的容器环境写入日志。

## 5. 支持包

```sh
sudo bash scripts/ops/diagnose.sh /tmp
# 输出 /tmp/chisabot-support-<UTC>.tar.gz（0600）
```

支持包包含：版本、`/health`、`/api/admin/health`、`/metrics`、容器状态、应用日志尾部（脱敏）、磁盘/内存、更新器服务与定时器状态、备份状态、host-monitor 输出、更新器审计尾部（脱敏）、配置键名（不含值）。发送给支持人员前请再次检查是否包含客户敏感信息。

## 6. 限流与背压

- 服务端全局 API 限流：`CHISABOT_API_RATE_LIMIT_PER_MINUTE`（默认 600，按客户端 IP/主体；0 关闭），超限返回 429 + `Retry-After`。
- 每用户并发回合上限：`CHISABOT_MAX_CONCURRENT_TURNS_PER_USER`（默认 4，0 关闭），超限返回 429 `turn_concurrency_limit`。
- SSE/WS 连接上限：`CHISABOT_MAX_SSE_PER_PRINCIPAL`（默认 16）、`CHISABOT_MAX_SSE_TOTAL`（默认 512）。
- 公网网关 nginx 另有 `limit_req`（30 r/s，burst 60）与 `limit_conn`（每 IP 20 连接），超限返回 429。
