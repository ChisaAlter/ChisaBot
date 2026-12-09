<p align="center">
  <img src="docs/images/logo.png" width="132" height="132" alt="ChisaBot 标志">
</p>

<h1 align="center">ChisaBot</h1>

<p align="center"><b>中文自托管 AI 伙伴工作台</b><br>以 Bot 联系人式持续对话组织日常协作、工具审批、本地智能体与云端浏览器执行。<br>支持 Web · Windows / macOS 桌面端 · Android 客户端。</p>

---

## 文档导航

| 文档                                         | 内容范围                                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [docs/architecture.md](docs/architecture.md) | 清理后的项目级分层架构：Web 前端、服务端核心、DSH 插件、桌面壳与 Android 混合架构         |
| [docs/deploy.md](docs/deploy.md)             | 容器化部署（Docker + s6）、PostgreSQL / PGlite 迁移、DSH 运行时、公网网关、备份与回滚手册 |
| [docs/release.md](docs/release.md)           | PC 双平台（指纹分流与 Ed25519 验签）、Android 分包签名与服务端在线更新发版 SOP            |
| [AGENTS.md](AGENTS.md)                       | 项目级工程红线、命令门禁、运行时陷阱与形式化验证要求                                      |

---

## 核心模块

| 路径                 | 职责                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------- |
| `app/`               | React 19 + TanStack Router / Query Web 工作台（单向数据层，支持桌面壳与移动端同源复用） |
| `server/`            | Hono 服务端 API、回合运行、三层插件治理、`local-agents` 调度、审批与模型路由            |
| `shared/`            | 跨端共享类型、协议常量、安全边界工具与 BFS 状态机模型检验器                             |
| `runtime/dsh/`       | 基于 Node.js 与 `@deepseek-ai/dsh` 的模块化会话内核运行时插件                           |
| `agent-computer/`    | 受网关策略与审计管控的 Playwright Chromium 浏览器与沙箱工作区服务                       |
| `pc/`                | Windows / macOS Electron 桌面客户端（支持本地内嵌 PGlite 服务端、SSH 隧道与远端直连）   |
| `android/`           | Kotlin + Jetpack Compose 客户端（主线 NSH 原生聊天层 + WebScreen 回退）                 |
| `browser-extension/` | 桌面浏览器伴侣扩展                                                                      |
| `examples/zh-CN/`    | 默认内置中文租户与角色配置包                                                            |
| `deploy/`、`docker/` | 容器 compose 编排、s6 进程树、认证网关、宿主机在线更新器与运维脚本                      |

---

## 5 分钟本地开发与验证

### 环境要求

- **Bun** `1.3.14`
- **Node.js** `>= 24.9`（DSH 运行时与桌面端打包依赖）
- **PostgreSQL**（启用 `pgvector` 扩展；桌面本地模式可使用内置 PGlite）

### 安装与启动

```sh
# 1. 安装工作区依赖（必须使用 --linker hoisted 以满足 shared/ 跨工作区解析）
bun install --frozen-lockfile --omit=peer --linker hoisted

# 2. 安装 DSH 运行时依赖
npm ci --prefix runtime/dsh

# 3. 准备环境变量并执行数据库迁移（含运行时表补齐）
cp .env.example .env
DATABASE_URL="postgres://user:pass@127.0.0.1:5432/chisabot" bun server/scripts/migrate.ts

# 4. 启动前后端开发服务
bun run dev
```

### 质量门禁与测试验证

本地执行 `bun install --frozen-lockfile --omit=peer --linker hoisted`（或 `.agents/setup.sh`）会通过跨平台 `prepare` 脚本 `bun scripts/setup-githooks.ts`，在未自定义 `core.hooksPath` 时自动启用仓库内置的 `.githooks/pre-commit`，在每次 `git commit` 时调用 `bun scripts/pre-commit.ts` 对暂存文件执行 `biome check --formatter-enabled=false --error-on-warnings` 与 `bun run check:arch`。为保持提交快速，钩子不包含全量 `typecheck`，提交 PR 前仍须运行 `bun run check`。

```sh
# 手动启用或本地复跑提交前钩子
git config core.hooksPath .githooks
bun scripts/pre-commit.ts

# PR 前完整静态快检：全工作区 typecheck + 0-warning Biome lint + AST 架构门禁
bun run check

# 高危状态机 BFS 形式化证明与属性测试
bun run test:formal

# 分端单元测试与回归测试
bun run test:server
bun run test:app
bun run test:pc

# 前端生产构建（含 generate:app-config + Vite 打包）
bun run --filter app build
```

---

## 开源许可

本项目基于 [MIT License](LICENSE) 开源；第三方组件与源码致谢见 [docs/THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md)。
