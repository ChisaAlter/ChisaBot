<p align="center">
  <img src="docs/images/logo.png" width="132" height="132" alt="ChisaBot 标志">
</p>

<h1 align="center">ChisaBot</h1>

<p align="center"><a href="README.en.md">English</a> · 简体中文</p>

<p align="center"><b>中文自托管 AI 伙伴工作台</b><br>以 Bot 联系人式持续对话组织日常协作、工具审批、本地智能体与云端浏览器执行。<br>支持 Web · Windows / macOS 桌面端 · Android 客户端 · 浏览器扩展。</p>

---

## 这是什么

ChisaBot 是一个可以部署在自己服务器或电脑上的 AI 工作空间。每个 Bot 是一个长期联系人，保留会话、记忆、技能与定时任务；需要动手时，它可以调用本地智能体、云端浏览器、连接器与设备能力，并在高风险动作前请求你的审批。

适合这些场景：

- **个人与团队助手**：把日常问答、资料整理、写作和代码协作放在同一个工作台，历史记录与记忆可导出、可删除。
- **自动化与定时任务**：用定时任务、事件触发器和工作流让 Bot 主动巡检、汇总或提醒。
- **受控执行**：浏览器操作、文件与命令执行、外部连接器调用都经过策略、审批与审计，默认不把数据发往未启用的遥测端点。
- **多端使用**：Web 工作台、Windows / macOS 桌面端（支持本地 PGlite 或远端服务器）、Android 客户端和浏览器扩展共用同一套账号与数据。

## 功能概览

- **Bot 联系人**：多 Bot、会话线程、流式回复、队列与打断、审批卡与问题卡、附件与预览。
- **技能与记忆**：内置中文技能包（含工程、研究、核实与使用手册），支持自定义技能、常驻指令与长期记忆。
- **自动化**：定时任务、事件触发、工作流与任务中心。
- **连接与扩展**：IM 渠道、MCP / 连接器、模型提供方与回退、浏览器扩展。
- **执行环境**：本地智能体、DSH 运行时、受策略管控的浏览器与沙箱工作区。
- **账号与数据**：设置页可导出个人数据、删除账号；保留策略与审计记录见 [数据保留](docs/data-retention.md)。
- **自托管与更新**：Docker Compose、PostgreSQL / PGlite、在线更新、桌面端与 Android 分发。

> 截图与界面预览：仓库目前仅内置 `docs/images/logo.png`；发布页与文档站会随版本补充界面截图，避免在 README 放置过期图片。

## 下载与安装

- **桌面端 / Android / 浏览器扩展**：从 [GitHub Releases](https://github.com/ChisaAlter/ChisaBot/releases) 下载最新版本资产（Windows NSIS、macOS DMG、Android 分包 APK、扩展包与 `SHA256SUMS.txt`）。
- **自托管服务端**：使用仓库内 `deploy/compose.yaml` 或按 [部署手册](docs/deploy.md) 手动部署。
- **从旧版本升级**：先阅读 [升级指南](docs/upgrade.md) 与 [数据保留](docs/data-retention.md)，再按 [在线更新](docs/online-update.md) 操作。

## 快速开始

### 环境要求

- **Bun** `1.3.14`
- **Node.js** `>= 24.9`（DSH 运行时与桌面端打包依赖）
- **PostgreSQL**（启用 `pgvector` 扩展；桌面本地模式可使用内置 PGlite）

### 本地开发

```sh
# 1. 安装工作区依赖（必须使用 --linker hoisted 以满足 shared/ 跨工作区解析）
bun install --frozen-lockfile --omit=peer --linker hoisted

# 2. 独立子项目不在根工作区内。agent-computer 参与 bun run check。
(cd agent-computer && bun install --frozen-lockfile --omit=peer)
npm ci --prefix runtime/dsh
# 运行桌面端测试时还需安装 PC 依赖
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --prefix pc

# 3. 准备环境变量并执行数据库迁移（含运行时表补齐）
[ -f .env ] || cp .env.example .env
# 在根 .env 中配置 DATABASE_URL，确保数据库已创建并支持 vector 扩展
bun --env-file=.env server/scripts/migrate.ts

# 4. 启动前后端开发服务
bun run dev
```

默认打开 `http://localhost:3010`，开发代理将 API 请求转发到 `3001`。开发服务和迁移命令共用根 `.env`。容器部署读取 `deploy/.env`，数据库模式见[部署手册](docs/deploy.md)，全部环境变量见 [配置参考](docs/configuration.md)。

### 质量门禁与测试验证

本地执行 `bun install --frozen-lockfile --omit=peer --linker hoisted`（或 `.agents/setup.sh`）会通过跨平台 `prepare` 脚本 `bun scripts/setup-githooks.ts`，在未自定义 `core.hooksPath` 时自动启用仓库内置的 `.githooks/pre-commit`，在每次 `git commit` 时调用 `bun scripts/pre-commit.ts` 对暂存文件执行 `biome check --formatter-enabled=false --error-on-warnings` 与 `bun run check:arch`。为保持提交快速，钩子不包含全量 `typecheck`，提交 PR 前仍须运行 `bun run check`。

```sh
# 手动启用或本地复跑提交前钩子
git config core.hooksPath .githooks
bun scripts/pre-commit.ts

# PR 前完整静态快检：7 步并行（typecheck、0-warning Biome lint、AST 架构门禁、i18n、版本一致性、泄漏扫描、数据格式）
bun run check

# 高危状态机 BFS 形式化证明与属性测试
bun run test:formal

# 分端单元测试与回归测试
bun run test:server
bun run test:app
bun run test:pc

# 前端生产构建（含 generate:app-config + Vite 打包）
bun run --filter app build

# 第三方许可报告与合规检查
bun run license:report
bun run check:licenses
```

## 文档导航

| 文档 | 内容范围 |
| --- | --- |
| [帮助中心](docs/help/README.md) · [English](docs/help/en/README.md) | 新手指南、功能说明、常见问题、故障排查与已知问题 |
| [快速上手](docs/help/getting-started.md) · [功能说明](docs/help/features.md) | 首次登录、首次引导、Bot 会话、技能、自动化与设置 |
| [常见问题](docs/help/faq.md) · [故障排查](docs/help/troubleshooting.md) | 登录、模型、连接器、更新与数据问题 |
| [配置参考](docs/configuration.md) | 环境变量、默认值、作用域与安全建议 |
| [系统架构](docs/architecture.md) | Web、服务端、DSH 插件、设备节点与 Android 的依赖边界 |
| [IM 接入](docs/im.md) · [自动化](docs/automation.md) | 接入消息渠道，配置定时任务、事件触发器和工作流 |
| [外部 API / MCP / CLI](docs/external-api.md) | 默认关闭的外部 REST/SSE API、MCP Streamable HTTP 与 `chisabot` CLI（Bearer 令牌、scope、限流与审计） |
| [在线更新](docs/online-update.md) · [升级指南](docs/upgrade.md) | 检查当前版本，判断网页刷新、客户端安装和服务端更新的区别 |
| [部署手册](docs/deploy.md) | 容器化部署（Docker + s6）、PostgreSQL / PGlite 迁移、DSH 运行时、公网网关、备份与回滚 |
| [数据保留](docs/data-retention.md) | 会话、事件、审计、附件与账号删除的保留策略 |
| [发版手册](docs/release.md) · [发版检查清单](docs/release-checklist.md) | PC 双平台、Android 分包签名、服务端在线更新与真机检查项 |
| [支持与 SLA](docs/support/sla.md) · [服务状态](docs/support/status.md) · [事件响应](docs/support/incident-response.md) | 支持渠道、响应预期、状态说明与安全事件处理 |
| [法律文档](docs/legal/TERMS.md) · [English](docs/legal/en/TERMS.md) | 服务条款、隐私政策、DPA、Cookie、退款与 EULA 模板（需法务审阅） |
| [第三方许可](docs/THIRD_PARTY_NOTICES.md) · [许可清单](docs/licenses/summary.md) · [SBOM](docs/licenses/sbom.json) | 第三方组件、源码致谢与机器可读许可清单 |
| [AGENTS.md](AGENTS.md) | 项目级工程红线、命令门禁、运行时陷阱与形式化验证要求 |
| [变更记录](CHANGELOG.md) · [历史设计索引](DESIGN.md) | 查找发布说明和源码注释引用的历史设计章节 |

## 核心模块

| 路径 | 职责 |
| --- | --- |
| `app/` | React 19 + TanStack Router / Query Web 工作台（单向数据层，支持桌面壳与移动端同源复用） |
| `server/` | Hono 服务端 API、回合运行、三层插件治理、`local-agents` 调度、审批与模型路由 |
| `shared/` | 跨端共享类型、协议常量、安全边界工具与 BFS 状态机模型检验器 |
| `runtime/dsh/` | 基于 Node.js 与 `@deepseek-ai/dsh` 的模块化会话内核运行时插件 |
| `agent-computer/` | 受网关策略与审计管控的 Playwright Chromium 浏览器与沙箱工作区服务 |
| `pc/` | Windows / macOS Electron 桌面客户端（支持本地内嵌 PGlite 服务端、SSH 隧道与远端直连） |
| `android/` | Kotlin + Jetpack Compose 客户端（主线 NSH 原生聊天层 + WebScreen 回退） |
| `browser-extension/` | 桌面浏览器伴侣扩展 |
| `examples/zh-CN/` | 默认内置中文租户与角色配置包 |
| `deploy/`、`docker/` | 容器 compose 编排、s6 进程树、认证网关、宿主机在线更新器与运维脚本 |

## 帮助、支持与安全

- 使用问题先看 [帮助中心](docs/help/README.md) 与 [常见问题](docs/help/faq.md)；仍无法解决时按 [支持说明](SUPPORT.md) 提交 Issue。
- 安全漏洞请按 [SECURITY.md](SECURITY.md) 私下报告，不要公开提交可利用细节。
- 参与贡献请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [行为准则](CODE_OF_CONDUCT.md)。

## 法律与隐私

- [服务条款](docs/legal/TERMS.md) · [隐私政策](docs/legal/PRIVACY.md) · [数据处理附录](docs/legal/DPA.md) · [Cookie 政策](docs/legal/COOKIE.md) · [退款政策](docs/legal/REFUND.md) · [最终用户许可协议](docs/legal/EULA.md)
- [信任页](docs/legal/TRUST.md) · [安全白皮书](docs/legal/SECURITY_WHITEPAPER.md) · [子处理者清单](docs/legal/SUBPROCESSORS.md) · [事件响应与泄露通知](docs/legal/INCIDENT_RESPONSE.md)
- 以上文档为**模板**，含 `[占位]` 主体信息，发布前需由法务审阅并替换为实际运营主体、联系方式与适用法域。
- 自托管部署的数据控制者通常是部署该实例的个人或组织；默认不开启 DSH 遥测，详见 [数据保留](docs/data-retention.md)。

## 开源许可

本项目基于 [MIT License](LICENSE) 开源；第三方组件、源码致谢与品牌资产说明见 [docs/THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md)，机器可读清单见 [docs/licenses/sbom.json](docs/licenses/sbom.json)，摘要见 [docs/licenses/summary.md](docs/licenses/summary.md)。
