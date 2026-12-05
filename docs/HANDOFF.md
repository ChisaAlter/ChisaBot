# ChisaBot 主线状态与开发交接摘要

> 更新日期：2026-12-05（基线：`v0.1.216`，`main` `90b3c315`）。全量看板与待办验收标准以 [ROADMAP.md](ROADMAP.md) 与 [BACKLOG.md](BACKLOG.md) 为准。

## 1. 当前主线状态

- **执行内核与会话层**：`CHISABOT_AGENT_KERNEL=dsh` 为现役唯一内置执行内核，客户端与服务端统一通过 `/api/conversations`、PostgreSQL `chisabot_local_*`（reader 4）及每账号独立 DSH Session 持久卷工作；已完成阶段感知实时插话、50ms 写库合批、单跳 SSE 与 DSH 连接池（`v0.1.177` / CB-143）、核心索引迁移 `0070`（`v0.1.181`）与非破坏性索引迁移 `0071_tool_operations_run_created_idx.sql`（`v0.1.192`）；`v0.1.193`–`v0.1.208` 连续落地场景化模型路由（CB-144）、输入框智能与生产修复（CB-145）、用量分析深化（CB-146）、结构化用户表单（CB-147）、Bot 工厂删除能力（CB-148，PR #628）、默认实时插话与全列宽文档流 / 单回合过程槽（`v0.1.205` / PR #635 / `DESIGN.md` §158）及 12 项聊天信任修复（CB-149–CB-160）；`v0.1.209` 新增 4 条幂等/非破坏性数据库迁移（`0072_local_events_prunable_created_idx.sql`、`0073_bot_threads_owner_cascade.sql`、`0074_live_panels_model.sql`、`0075_backfill_live_panels_model.sql`），落地「开场一句」过程话三大边界读时裁剪（CB-028，PR #661）、本地对话事件保留策略与 CB-160 时间戳先具化裁剪（CB-031，PR #662）、`chisabot_bot_threads` 孤儿巡检与删用户级联（CB-026，PR #663）、面板级独立模型与无 ALS 显式透传/审计/回退（CB-088，PR #665），以及 DSH 运行时 10 包 `@deepseek-ai/dsh*` `0.2.2-rc.1` 锁步与安全覆盖升级（`zod@4.6.7` / `undici@8.14.0` / `ws@8.23.1` / `cross-spawn@7.1.2` / `fflate@0.8.3`，PR #658/#668）；`v0.1.211`（零新增迁移）进一步根治 PG `= ANY($N::text[])` 数组参数字面量报错、活动回合收敛、工具自恢复误挂兜底、默认模型目录漂移与 403 订阅剔除、Bot `ask` 模式云电脑审批门控与删 Bot 清理已终态定时任务；`v0.1.213`（PR #678–#681，零手工迁移）进一步落地任务中心主动治理门、长期关注项 `Watch Items`（5 张表开机 `ensure()` 懒建表）与晨报主动摘要（CB-161，DESIGN §165）、后台任务四模块仓库治理（DESIGN §164）、跨进程防回滚 `gateway-role-sync`（`role_version` + SQLite outbox）与并发热路径性能优化。
- **外观、多端体验与性能收口**：`v0.1.170`–`v0.1.183` 落地 ProkBot 对标 Wave 1–10 与四轴外观重设计（`DESIGN.md` §154，彻底下线重型液态玻璃透镜）；`v0.1.184`–`v0.1.192` 补齐六套定制主题、全量六模块审查优化、输入框图片预览与对话弹跳根治及设置页切页秒开修复；`v0.1.206` 上线 Chrome / Edge 浏览器伴侣扩展与全端浏览器实时预览大卡、长对话按页加载更早历史与桌面侧栏浮层整理（PR #630/#632/#634/#638，`DESIGN.md` §159）；`v0.1.207` 修复顶栏工作状态胶囊对齐与回合结算上跳（PR #640）；`v0.1.208` 集中收口 12 项网页与聊天信任问题（CB-149–CB-160，PR #641–#648 / #651–#655：1:1 聊天气泡与时间戳、停止空回复、侧栏未读与搜索、图片占位统一状态机 §161、起手句信任收口、安装横幅普通布局流、工具失败恢复与智能体提供方配置及 420px 窄屏长路径换行修复与三视口实机截图覆盖）；`v0.1.209` 补齐右栏面板卡片完整统一模型目录与回退提示条（CB-088，`DESIGN.md` §109.4 & §163）、`verify-ui` 自验收驱动全链路收敛超时与优雅清理（PR #657）以及全仓长连接 SSE `idleTimeout: 0` 与 PC 刷盘竞态修复（PR #666）；`v0.1.211` 收口删除活跃 Bot 零 404 风暴与 `kept-page` 驱逐、折叠态失效模型提示展开、上下文环防 `0%` 跳变、云端接管抑制未回答误判与 `/chat-shots` 404/`/screenshot` 503 消除、相对时间未来漂移、浮空输入栏底缘 `clip-path` 裁切、KaTeX 公式渲染（`@streamdown/math` + `katex`）及 Live Panel 去重与窄栏单态表格；`v0.1.212` 升级右栏「任务」为审批与后台任务统一指挥中心（角标去重、折叠把手角标、主题对比度、零空闲轮询、统一走 `client.ts` 与鉴权路由清理），并上线工作区文件卡片收紧匹配与 PDF 鉴权 `blob:` 预览、紧凑多图牌组标题边界恢复、宽屏输入栏与对话流对称对齐以及 `katex@0.19.1` 升级；`v0.1.213` 进一步完成首屏重型弹层按需拆包与全端零回流性能优化、PC 窗口边界/HiDPI 最小高度与 `pc:update-progress` 实时速率通道、PDF/Word 预览容错、`ModelPickerOpenRequestContext` 状态直驱及 `dompurify@3.5.0` 升级；`v0.1.214`–`v0.1.215`（PR #683–#685）完成「回到底部」居中跟随与顶栏忙碌胶囊居中修复（#683）、全量设置与管理台统一基础原语及弹窗编辑流重设计（#684，`DESIGN.md` §166）以及左边栏一体化贴顶整卡与收起态顶栏融合浮岛（#685，`DESIGN.md` §167）；`v0.1.216`（PR #687–#688）落地聊天双轨气泡、出版级 Markdown 排版与页脚按需展开思考过程（#687，`DESIGN.md` §168），以及主工作区空间玻璃重设计、透明无底 PC 窗控、顶部有机灵动伙伴岛（Portal 化悬浮详情卡）与右栏无虚线空态工作台（#688，`DESIGN.md` §169）。
- **PC 更新验签、跨端发布与客户端分发**：全端版本（根 `package.json`、`pc/package.json`、`android/app/build.gradle.kts`）自 2026-11-17 起统一同步发版（`v0.1.216` 对应 Android `versionCode 396`）；Windows / macOS 通用版自 `v0.1.142` 起强制启用 Ed25519 清单验签（公钥 `efcef1f2`，Authenticode 仍暂缓，见 [pc-update-signing.md](pc-update-signing.md)），桌面端内置本地前端并按「版本高者优先」加载（`v0.1.154` / CB-129）；PR #649 上线 macOS 固定双池跨架构容灾构建流水线（主池 `pc-mac` `macos-15-intel` + 备池 `pc-mac-fallback` `macos-15`，共享 `.github/actions/build-pc-mac`）；Android CI 内 `ANDROID_*` Secrets 自动签名已于 `v0.1.206` / `v0.1.207` 正式生效（CB-032 已收口，`signed_apk_url` 仅作离线兜底），`v0.1.210`（PR #671 / #672）起默认主线正式切换为 NSH 原生 1:1 聊天主入口 + 同源 WebView 混合宿主（`minSdk = 26`、AGP 变体隔离生成资产、Release `arm64-v8a`/`armeabi-v7a`/`x86_64` 三架构分包瘦身、保留 `-Pchisabot.enableNsh=false` 回退），内置 `Updater.kt` 系统等级与多 ABI 匹配拦截、`release.yml` 三分包验签及 `check-release-assets.mjs` 完整性把关。当前 Windows 外壳指纹 `c64ae67f15a8810b`（较 `v0.1.215` `7314f9105596bec5` 因 `8769113` 图标修复变更，Windows 提示重新安装以刷新图标且保留数据），客户端代码指纹 `cd28bd66ba6121aa`。
- **多用户与配额状态**：网关签名身份（`CHISABOT_GATEWAY_SECRET`）、角色隔离、共享记忆/全局共享技能及按用户日/月模型配额上限（`CB-045` / 迁移 `0069`）已全部落地；`CHISABOT_ACCOUNTS_UI` 默认开启界面入口（仅需隐藏时设为 `0`/`false`），登录网关 `config.json` 仍需显式开启 `"invites": true` 才允许邀请新账号（见 [朋友账号](accounts.md)）。
- **真实待完成项**：`CB-026` 尚未在真实生产库执行 `server/scripts/conversation-inventory.ts` 只读统计孤儿指针行（代码与 `0073` 迁移已合入 `v0.1.209`，待生产实跑核查闭环）；`CB-120`/`CB-121`/`CB-122`/`CB-148` 仍待正式登录环境实机验收；`CB-017`/`CB-018`/`CB-019`/`CB-034`/`CB-067` 等真机终验、旧 `0.2.x` 手动重装、真实外部凭据与产品取舍项需所有者配合推进（`CB-032` 已生效收口，详见 [ROADMAP.md](ROADMAP.md) 与 [BACKLOG.md](BACKLOG.md)）。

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
