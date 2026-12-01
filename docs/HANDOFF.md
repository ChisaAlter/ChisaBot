# ChisaBot 主线状态与开发交接摘要

> 更新日期：2026-12-02（基线：`v0.1.208`，`main` `6377206e`，待宿主机部署与打标）。全量看板与待办验收标准以 [ROADMAP.md](ROADMAP.md) 与 [BACKLOG.md](BACKLOG.md) 为准。

## 1. 当前主线状态

- **执行内核与会话层**：`CHISABOT_AGENT_KERNEL=dsh` 为现役唯一内置执行内核，客户端与服务端统一通过 `/api/conversations`、PostgreSQL `chisabot_local_*`（reader 4）及每账号独立 DSH Session 持久卷工作；已完成阶段感知实时插话、50ms 写库合批、单跳 SSE 与 DSH 连接池（`v0.1.177` / CB-143）、核心索引迁移 `0070`（`v0.1.181`）与非破坏性索引迁移 `0071_tool_operations_run_created_idx.sql`（`v0.1.192`）；`v0.1.193`–`v0.1.205` 连续落地场景化模型路由（CB-144）、输入框智能与生产修复（CB-145）、用量分析深化（CB-146）、结构化用户表单（CB-147）、Bot 工厂删除能力（CB-148，PR #628）及默认实时插话与全列宽文档流 / 单回合过程槽（`v0.1.205` / PR #635 / `DESIGN.md` §158）；`v0.1.208` 零新增数据库迁移（CB-160 采用零迁移只读精确回填消息时间戳）。
- **外观、多端体验与性能收口**：`v0.1.170`–`v0.1.183` 落地 ProkBot 对标 Wave 1–10 与四轴外观重设计（`DESIGN.md` §154，彻底下线重型液态玻璃透镜）；`v0.1.184`–`v0.1.192` 补齐六套定制主题、全量六模块审查优化、输入框图片预览与对话弹跳根治及设置页切页优化；`v0.1.206` 上线 Chrome / Edge 浏览器伴侣扩展与全端浏览器实时预览大卡、长对话按页加载更早历史与桌面侧栏浮层整理（PR #630/#632/#634/#638，`DESIGN.md` §159）；`v0.1.207` 修复顶栏工作状态胶囊对齐与回合结算上跳（PR #640）；`v0.1.208` 集中收口 12 项网页与聊天信任问题（CB-149–CB-160，PR #641–#648 / #651–#655：1:1 聊天气泡与时间戳、停止空回复、侧栏未读与搜索、图片占位统一状态机 §161、起手句信任收口、安装横幅普通布局流、工具失败恢复与智能体提供方配置及 420px 窄屏长路径换行修复与三视口实机截图覆盖）。
- **PC 更新验签、跨端发布与客户端分发**：全端版本（根 `package.json`、`pc/package.json`、`android/app/build.gradle.kts`）自 2026-11-17 起统一同步发版（`v0.1.208` 对应 Android `versionCode 388`）；Windows / macOS 通用版自 `v0.1.142` 起强制启用 Ed25519 清单验签（公钥 `efcef1f2`，Authenticode 仍暂缓，见 [pc-update-signing.md](pc-update-signing.md)），桌面端内置本地前端并按「版本高者优先」加载（`v0.1.154` / CB-129）；PR #649 上线 macOS 固定双池跨架构容灾构建流水线（主池 `pc-mac` `macos-15-intel` + 备池 `pc-mac-fallback` `macos-15`，共享 `.github/actions/build-pc-mac`）；Android CI 内 `ANDROID_*` Secrets 自动签名已于 `v0.1.206` / `v0.1.207` 正式生效（CB-032 已收口，`signed_apk_url` 仅作离线兜底）。当前 Windows 外壳指纹 `7314f9105596bec5`（不变，无需重装），客户端代码指纹 `387958bacbc218e6`。
- **多用户与配额状态**：网关签名身份（`CHISABOT_GATEWAY_SECRET`）、角色隔离、共享记忆/全局共享技能及按用户日/月模型配额上限（`CB-045` / 迁移 `0069`）已全部落地；`CHISABOT_ACCOUNTS_UI` 默认开启界面入口（仅需隐藏时设为 `0`/`false`），登录网关 `config.json` 仍需显式开启 `"invites": true` 才允许邀请新账号（见 [朋友账号](accounts.md)）。
- **真实待完成项**：`CB-120`/`CB-121`/`CB-122`/`CB-148` 仍待正式登录环境实机验收；`CB-017`/`CB-018`/`CB-019`/`CB-034`/`CB-067` 等真机终验、旧 `0.2.x` 手动重装、真实外部凭据与产品取舍项需所有者配合推进（`CB-032` 已生效收口，详见 [ROADMAP.md](ROADMAP.md) 与 [BACKLOG.md](BACKLOG.md)）。

## 2. 常用本地验证命令

完整开发与测试规范见 [本地开发参考](development.md)、[测试与验证](testing.md) 与根 [AGENTS.md](../AGENTS.md)：

```sh
# 1. 本地快速门禁（typecheck +全仓 Biome 零错误零警告，每次提交前必跑）
bun run check

# 2. 服务端与前端测试（前端测试必须走 test:app 隔离运行，切勿裸跑 bun test app/tests）
bun run test:server
bun run test:app

# 3. 文档真相守卫与实机浏览器 UI 自验收
bun test server/tests/docs-truth-guards.test.ts
bun run verify:ui

# 4. 完整门禁（PR 前）与格式检查
bun run check:full
bun run format:check
```

涉及 PostgreSQL / `pgvector` 的服务端集成测试与 DSH 恢复测试（`bun run test:dsh`）必须使用独立测试库（`TEST_DATABASE_URL` / `CHISABOT_DSH_TEST_DATABASE_URL`），严禁连接正在使用的开发主库或生产数据库。

## 3. 关键文档导航

- **看板与待办**：[ROADMAP.md](ROADMAP.md) · [BACKLOG.md](BACKLOG.md)
- **视觉与性能红线**：[DESIGN.md](../DESIGN.md) · [desktop-performance-guardrails.md](desktop-performance-guardrails.md)
- **系统架构与数据表**：[architecture.md](architecture.md) · [data-model.md](data-model.md) · [features.md](features.md)
- **环境变量与部署运维**：[configuration.md](configuration.md) · [deploy/README.zh-CN.md](../deploy/README.zh-CN.md) · [ops/README.md](ops/README.md)
- **测试、发布与回滚**：[testing.md](testing.md) · [release.md](release.md) · [pc-update-signing.md](pc-update-signing.md) · [ops/deploy.md](ops/deploy.md)
