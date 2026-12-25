# AGENTS.md — ChisaBot

面向编码智能体与维护者的项目级工程红线、门禁命令与运行时陷阱单信源。架构全貌见 [docs/architecture.md](docs/architecture.md)，部署与发版见 [docs/deploy.md](docs/deploy.md) 与 [docs/release.md](docs/release.md)。

## 命令清单（Commands）

- **提交前自动钩子**：`bun install`（经跨平台 `prepare` 脚本 `bun scripts/setup-githooks.ts`）与 `.agents/setup.sh` 仅在本地尚未设置 `core.hooksPath` 时自动写入 `git config core.hooksPath .githooks`（不会覆盖既有自定义配置），在每次 `git commit` 时执行 `.githooks/pre-commit` → `bun scripts/pre-commit.ts`（对暂存文件运行 `biome check --formatter-enabled=false --error-on-warnings` 与 `bun run check:arch`）。如需手动启用或本地复跑，可执行 `git config core.hooksPath .githooks` 或 `bun scripts/pre-commit.ts`。
- **快速门禁**：`bun run check`（本地串联含 `server` / `agent-computer` / `app` / `browser-extension`（含各子项目 `tests`）及根级 `deploy` / `scripts`（`tsconfig.tooling.json`）的 `typecheck` + 0-warning Biome lint + `scripts/check-arch.ts` AST 架构门禁；提交前钩子不含全量 `typecheck`，CI 中 Biome lint 在独立并行 job `biome` 中执行，提交 PR 前仍须运行 `bun run check`）。
- **形式化与属性测试**：`bun run test:formal`（运行 `server/tests/formal-*.test.ts`，高危状态机 BFS 证明与 `fast-check` 属性测试）。
- **分端测试**：`bun run test:server`（仅运行非 `formal-*.test.ts` 的服务端测试；完整服务端验证请配合 `bun run test:formal` 或直接运行 `bun run check:full`）、`bun run test:app`、`bun run test:pc`、`bun run test:agent-computer`、`bun run test:extension`、`bun run test:arch`（校验 `scripts/check-arch.ts` Rule 11 单测）、`bun run test:ops`（运行 `scripts/ops/monitor-instance.test.mjs`）、`bun run test:updater`（运行 `deploy/updater/tests/update-cutover.sh` 与 `release-gate.sh` 等更新器测试，可传 `browser-extension/dist` 校验真实扩展产物，需 Bash 环境）、`bun run test:auth-web`（运行 `deploy/public/tests/auth-web.browser.test.cjs`，需 Playwright Chromium、本机 Chrome 或设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`，不纳入 `check:full`）、`bun run test:android`、`bun run check:android`（NSH 默认模式：`nshCheck`、`nshTest`、`testDebugUnitTest`、`lintDebug`、`assembleDebug`）与 `bun run check:android:web-only`（`-Pchisabot.enableNsh=false` 模式的 `testDebugUnitTest`、`lintDebug`、`assembleDebug`；均需本地安装 Gradle 与 JDK 17，与 CI 并行任务 `android-nsh` / `android-web-only` 保持一致）。
- **变更感知的快速反馈**：`bun run test:changed`（按 git diff 的 import graph 选出受影响测试并运行，默认比较 `origin/main`，可用 `--base <ref>` 指定；全局配置变化时回退全量非 formal 测试）、`bun run test:related -- <文件...>`（按指定文件选测试）、`bun run lint:changed`（只 lint 变更文件及其直接 importer，含 type-only importer；`biome.json` 等配置变化时回退全量 lint）、`bun run test:tooling`（运行 `scripts/*.test.ts`）。这些是本地快速反馈入口，不改变 `bun run check`、`test:server`、`test:app` 等现有门禁的默认行为。
- **macOS 便携性 CI**：`macos-tests` 并行任务在 macOS 运行分端测试、更新器与容器静态校验；本机运行 `test:agent-computer` 前需 `bunx playwright-core install chromium` 或设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`。
- **前端构建**：`bun run --filter app build`（依次执行 `generate:app-config` 与 Vite 生产构建）。
- **浏览器扩展构建**：`bun run build:extension`（打包 MV3 扩展产物并校验 `browser-extension/manifest.json`，输出至 `browser-extension/dist/`）。
- **发版清单版本一致性检查**：`bun run check:versions`（运行 `scripts/check-version-parity.mjs`，校验 `package.json`、`pc/package.json`、`pc/package-lock.json`（含 `packages[""].version`）、`browser-extension/manifest.json` 与 `android/app/build.gradle.kts` 五份清单版本一致，可选 `--tag v<version>`）。
- **数据格式发布记录**：`bun run record:data-format` 在发版前把 `server/src/data-format.ts` 的 `{ writes, reads }` 与当前版本写入 `server/data-format-released.json`；`bun run check:data-format` 校验记录与当前代码/版本一致。提升 `writes` 必须分两个版本（先提 `reads`，再提 `writes`），见 `docs/release.md` 第 7 节。
- **仓库泄漏/卫生扫描**：`bun run check:leak`（运行 `scripts/scan.mjs`，扫描已跟踪文件中的密钥、个人路径/邮箱、禁止文件与根文件/包字段；命中密钥只显示前 6 位与长度或 `<redacted>`，绝不打印全文；`.scan-extra` 仅允许本地未跟踪文件）。`bun run test:scan` 运行扫描器单测。
- **容器与信任边界静态校验**：`bun run check:containers`（运行 `scripts/check-containers.ts`，校验五份 Dockerfile 的 `COPY` 路径、`agent-computer/Dockerfile` 的 `shared/` 运行时导入覆盖、Playwright 版本一致性、根工作区 `patches/` 与 `--linker hoisted` 契约、全部 `docker/s6/` 与 `deploy/migrate-wait.sh` 的 `sh -n` 语法，以及执行 `sh scripts/ops/check-trust-boundary.sh`；与 CI 并行任务 `container-checks` 保持一致）。
- **工作流与 Shell 脚本静态检查（仅 CI 强制，本地按需复现）**：`actionlint -ignore 'specifying action .\$/\.github/actions/\S+. in invalid format because ref is missing'`（需本机安装 `actionlint` 与 `shellcheck`，校验 `.github/workflows/` 及内联 `run:` 脚本，同时保留 `zizmor` 强制要求的 `$/` 本地复合 action 语法）与 `git ls-files -z '*.sh' '.githooks/*' | xargs -0 shellcheck -x -P SCRIPTDIR`（与 CI 并行任务 `workflow-and-shell-lint` 保持一致；不接入本地 pre-commit 钩子以免阻塞 Windows/macOS 开发环境）。
- **DSH 与桌面内置服务端暂存校验**：先执行 `npm --prefix runtime/dsh ci --omit=dev --ignore-scripts --no-audit --no-fund` 安装 DSH 运行时生产依赖与 `bun run build:extension` 构建浏览器扩展产物，再运行 `bun run verify:desktop-staging --extension-dir browser-extension/dist`（按序校验 `deploy/dsh/compatibility.mjs`、`runtime/dsh/src/` ESM 导入与 `pc/scripts/stage-local-server.js` 暂存及 `--verify-dir` 布局含 `core/extension/`，与 CI 并行任务 `dsh-and-desktop-staging` 保持一致）。
- **数据库迁移**：`DATABASE_URL=<url> bun server/scripts/migrate.ts`（PostgreSQL + `pgvector`，同步执行 `ensureAllRuntimeTables`）。

## 运行时陷阱（Runtime Traps）

- **Bun 定时器挂起**：测试中若 `AbortSignal.timeout` 是唯一活跃定时器会导致进程永久挂起，必须附带兜底 `setTimeout`（结束时 `clearTimeout`）。
- **Bun#9882（Upgrade Socket）**：测试环境下 `node:http` 的 `upgrade` socket 处于失效状态；构建 WebSocket / HTTP Upgrade 测试服务端必须使用 `node:net`。

## 领域红线（Domain Red Lines）

1. **插件存储物理三层分离**：[server/src/plugins/store.ts](server/src/plugins/store.ts) 下严格保持 [grant-store.ts](server/src/plugins/store/grant-store.ts)（Layer 1 授权与技能）→ [policy-store.ts](server/src/plugins/store/policy-store.ts)（Layer 2 策略与审批门禁）→ [audit-store.ts](server/src/plugins/store/audit-store.ts)（Layer 3 追加式审计）物理分离，严禁合并层级或绕过 `callTool` 执行链。
2. **会话运行死锁高危区**：[server/src/local-conversations.ts](server/src/local-conversations.ts) 及其拆分目录 `server/src/local-conversations/` 与 [server/src/conversation-runtime.ts](server/src/conversation-runtime.ts) 涉及回合租约（turn lease）、停止（stop）与崩溃恢复（recovery），改动须保持最小面并配套回归测试。
3. **纯 Wiring Root 与统一 DDL**：[server/src/index.ts](server/src/index.ts) 仅作依赖装配与生命周期入口（严格 ≤ 800 行，禁止内联业务逻辑及 SQL/DDL）；未冻结进 Drizzle SQL 迁移的运行时表 DDL 必须统一维护在 [server/src/db/ensure-runtime-tables.ts](server/src/db/ensure-runtime-tables.ts)。
4. **桌面自更新链验证**：改动 `pc/src/update-*.js` 或 [pc/src/updater.js](pc/src/updater.js) 时，必须验证 `previous -> current` 完整自更新链路（含 Ed25519 验签、`chisabotShell` / `chisabotClient` 分流与完整重装）。
5. **不可信内容与身份边界**：任何进入模型提示词的外部不可信内容必须经 `markUntrusted` 包裹；严禁信任请求体中的 bot/user 身份字段，必须依赖签名身份断言与服务端会话解析。
6. **高危状态机形式化证明**：并发锁、多层鉴权、一次性 CAS 审批、断线重连同步账本等高危状态机，必须编写 `formal-*.test.ts`，结合 [shared/verification/model-checker.ts](shared/verification/model-checker.ts) 的 BFS 模型检验与 `fast-check` 属性测试。
7. **禁止正则源码守卫测试**：永久禁止新增或恢复使用 `readFileSync` 正则扫描源码 / CSS 的补丁守卫测试；架构依赖与文件规范统一由 `scripts/check-arch.ts` AST 门禁及行为测试保障。
8. **前端单一布局与设计系统原语**：登录态全站统一三层壳（`AuthedShell` → `GlassShell / MonolithFrame` → `PageShell`），非纯重定向/非白名单布局路由必须由 `PageShell` 承载（嵌入页用 `fullHeight`）；通用交互收敛至 6 个规范原语（`PageShell`、`GlassTabs`/`SettingsTabs`、`PageRows`+`SettingsRow`、`Card`（含 `variant="table"`）、`DetailPanel`、`Dialog`/`ErrorCard`/`EmptyState`），严禁回潮 `SettingRow`/`ListRow`/`.sg-segmented`/`.sg-lrow`/`.sg-srow`/`.tc-*` 废弃方言或在 `app/src/components/**` 新增散落 `.css`；玻璃模糊与动效遵守 GPU 预算（零 `-webkit-backdrop-filter`、非 `none` `backdrop-filter` 仅限受控材质白名单且 `blur <= 16px`、默认零 SVG 光学滤镜、零 `transition: all`/布局属性 `will-change`/顶层壳几何过渡、零根级 `html[...]/body *` 通用后代选择器、零 `document.body`/`documentElement` 子树 `MutationObserver` 与 Electron `sendSync`），由 [scripts/check-arch.ts](scripts/check-arch.ts) Rule 10–17 与 `biome.json` 静态锁死。
