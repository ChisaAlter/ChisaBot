# AGENTS.md — ChisaBot

面向编码智能体与维护者的项目级工程红线、门禁命令与运行时陷阱单信源。架构全貌见 [docs/architecture.md](docs/architecture.md)，部署与发版见 [docs/deploy.md](docs/deploy.md) 与 [docs/release.md](docs/release.md)。

## 生产门禁与团队协作铁律（北辰团队）

> 本节为团队最高优先级协作与生产门禁铁律，与下文既有工程命令、领域红线、运行时陷阱并存；若历史表述与本节门禁冲突，以本节为准。既有构建/检查命令、领域红线、`tokens.css` 与 `check-arch` 规则继续有效。

1. **全项目最高原则：严禁多套方案多套系统叠加（Chisa 原话）**：

   > 还有。最高级别的标准，任何开发严禁多套方案多套系统叠加，必须保持整个项目统一性和简洁性。任何修复都需要基于这个原则

   - 修复 = 删旧逻辑、收口唯一入口唯一系统，严禁两套实现、两套状态、两套样式、平行兼容分支或旁路 wrapper 并存。
   - 每个 PR 描述必须回答「PR 两问」：①本 PR 删掉了哪部分旧实现/旧分支（列具体文件/函数/分支）？②修改后系统中做这件事的路径有几条（主路径必须 1 条）？独立 QA 拥有一票否决权：答不上或留两套并存直接打回，不进合并。
2. **开源复用优先与许可证红线（Chisa 原话）**：

   > 我提的所有问题，优先去openbot，dsbot等等热门bot项目里找实现，除非它们也没做过的，否则严禁你自己实现
   > 总之就是优先使用别人已经写好的代码，拿来改改用，严禁自己实现，因为你写的都是一坨屎
   > 除非非常特别，GitHub也找不到可以使用的代码，才必须让我同意后才能自己实现。

   - 薄接线 / props / 接口映射适配层可以直接写；自研 UI 组件壳、交互组件、新样式结构或业务模块前，必须先报北辰查过的仓库与关键词、无可用实现的原因与最小自研范围，由北辰报莉莉转 **Chisa 本人事前批准**。
   - 许可证红线：**OpenBot（`openbot-hub/openbot`）为 PolyForm-Noncommercial-1.0.0，严禁复制/改编任何代码进本 MIT 仓库**（只读参考思路可以）；**DS-Bot（`Fei-Craft/DS-Bot`，dev 分支）为 Apache-2.0，优先移植参考**，移植/改编须保留版权头/NOTICE 并在 PR 注明来源仓库、完整 commit SHA、文件路径、适配点与删掉旧文件清单；其它 MIT/Apache/BSD 项目可用；GPL/AGPL 项目先停下报北辰审批。
3. **最高测试原则：穷举实机测试、严禁假装测试（Chisa 原话）**：

   > 任何功能都需要QA穷举级别的全量实机测试，必须有严格的测试用例，测试用例必须针对开发的功能和涉及的功能进行全量穷举。严禁进行绕过各种条件的假装测试。

   - PR 必附穷举用例矩阵（用例编号、前置条件[OS/壳或浏览器/视口宽/深浅主题/插话与审批态等]、输入样本、具体操作步骤、可断言预期），覆盖被开发功能本身与全部受影响关联功能，QA 先审矩阵漏项。
   - 服务端/状态机验收用 Docker 隔离真实 Postgres（独立库随机端口）+ 真实 HTTP/SSE + hermetic replay（PGlite 不单独替代）；桌面能力必须在打包/安装后的真实 Electron 壳以**正常双击参数**（严禁权限/sandbox hack flag）+ 全新隔离 userData 实测（Windows Ayase、Mac mini 均隔离目录，不碰真实进程/userData），并读回真实 OS 状态（如 OS 剪贴板逐字比对）。
   - 严禁 mock 被测接口冒充实机验收（纯函数/分支单测只作补充证据）、严禁 `.skip`/`todo`/假跳过/吞错/超时跳过/只断言存在；fail-closed，任一新增或验收用例失败即整体失败。

4. **前端单一方案与样式硬红线（Chisa 原话，一字不差）**：

   > 所有的前端，都只保留一套最终的方案和样式。严禁多套方案叠加

   - 同一组件/模式只保留一套最终实现和一套样式规则；修样式直接删旧规则，严禁叠更高优先级覆盖。
   - 组件只用 `app/src/components/ui/` 唯一原语；颜色只走 `app/src/styles/tokens.css` 令牌，严禁裸 hex/rgb。
   - 禁止新建带版本号的全局样式文件（如 `xxx-v94.css`）；未经 Chisa 批准，不写前端底座重构代码。
   - 本前端红线优先级高于「旧屏不强制重做」、历史兼容或旧屏惯例等宽松表述，但不推翻 `tokens.css`、`ui` 原语、`check-arch` 等现行静态门禁。
5. **PR 与合并门禁**：所有写码线程只准在 feature 分支推送并用 `gh pr create` 开 PR，严禁直推/合并 `main`、严禁 `--admin` 绕过、严禁写码线程自行给 PR 打 `chisabot/local-ci` 状态、严禁自行部署生产。
6. **独立 QA 与 local-ci**：只有独立 QA 验证线程（与写码线程分开、只验证不写产品功能代码）在隔离环境跑完本地 Linux 验证后，才有权对精确完整 head SHA 用 `gh api` 打 commit status `context=chisabot/local-ci`（通过才打 `state=success`，不过只能打 `failure` 或 `pending`）。门禁检查为本地 Linux 的 `bun run check`、`bun run build`、`bun run test:server` 与隔离发消息链路验证（涉及 Windows 壳打包时加跑 Windows 验证）。
7. **云 CI 现状与准入门禁**：GitHub Actions 云 CI 因账号额度限制目前秒拒，不要依赖它也不要加 `run-heavy-ci`；以必需状态 `chisabot/local-ci=success` 与分支最新（strict）为准。
8. **合并权唯一归属北辰 Captain**：确认 QA 对精确 head 打了 `chisabot/local-ci=success` 且分支最新后，只由北辰执行 `gh pr merge <N> --repo ChisaAlter/ChisaBot --merge --match-head-commit <完整head sha>`。
9. **部署与热修纪律**：非热修改动攒每日最多一次上线窗口（Chisa 指定上线除外）；线上出现发消息/核心链路不可用级问题时立即冻结其它合并与部署，全库只留 1 条热修线。生产部署只能由北辰通过宿主机更新器执行（先 `request.sh status` 确认空闲，再 `ACTOR=beichen /opt/chisabot-updater/request.sh update-exact <完整 main merge sha>`，核 `/api/version` 的 `buildId`/`commit` 与 `/health`），严禁子线程各自 `docker compose up` 或绕过更新器。
10. **隔离验证红线**：所有复现、测试、截图一律在独立实例（独立端口、独立隔离数据库[状态机/服务端验收用真实 Postgres]、独立 userData/浏览器 profile）进行；严禁在 Chisa 的真实账号/真实对话里建测试数据，严禁关闭或抢占 Chisa 正在用的窗口、严禁接管鼠标键盘。
11. **模型与并发纪律**：团队统一模型 `moonshotai/kimi-k3.2-flash`（reasoning high，Kimi 限额时兜底 `particle/particle-1`）；写码线程常态最多同时 2 条，同一状态机（收件箱/队列/暂停/插话）或同一全局样式文件同一时刻只准 1 条写码线程；严禁 swarm。旧小爱团队未合分支只读参考，不直接合并或 cherry-pick。
12. **证据汇报**：汇报必须附精确 commit SHA、部署 `buildId`（涉及时）、隔离环境真实截图与测试输出摘要，禁止只报「自测全绿」；大改/产品方向/改设置语义/前端大改须先给 Chisa 方案与真图获批，普通 bug 小步热修经独立 QA 绿门禁后由北辰合并上线并直接报 Chisa。

## 命令清单（Commands）

- **提交前自动钩子**：`bun install`（经跨平台 `prepare` 脚本 `bun scripts/setup-githooks.ts`）与 `.agents/setup.sh` 仅在本地尚未设置 `core.hooksPath` 时自动写入 `git config core.hooksPath .githooks`（不会覆盖既有自定义配置），在每次 `git commit` 时执行 `.githooks/pre-commit` → `bun scripts/pre-commit.ts`（对暂存文件运行 `biome check --formatter-enabled=false --error-on-warnings` 与 `bun run check:arch`）。如需手动启用或本地复跑，可执行 `git config core.hooksPath .githooks` 或 `bun scripts/pre-commit.ts`。
- **快速门禁**：`bun run check`（`scripts/run-check.ts` 并行 7 步：typecheck（含 `server` / `agent-computer` / `app` / `browser-extension`（含各子项目 `tests`）及根级 `deploy` / `scripts`（`tsconfig.tooling.json`））+ 0-warning Biome lint + `scripts/check-arch.ts` AST 架构门禁 + `check:i18n` + `check:versions` + `check:leak` + `check:data-format`；其中 `scripts/check-arch.ts` 的 Rule 36（docs-config）双向核对 `docs/configuration.md` ↔ 代码实际读取的环境变量 ↔ `.env.example`（提取器 `scripts/lib/config-keys.ts`，独立运行 `bun scripts/check-docs-config.ts`）；提交前钩子不含全量 `typecheck`，CI 中 Biome lint 在独立并行 job `biome` 中执行，提交 PR 前仍须运行 `bun run check`）。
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
