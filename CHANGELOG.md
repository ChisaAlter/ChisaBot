# Changelog

本项目正在进行架构重构与文档重建；`v0.1.216` 及之前版本的历史变更记录可在 Git 历史与 [GitHub Releases](https://github.com/ChisaAlter/ChisaBot/releases) 查阅。

## Unreleased

## 0.1.226 — 2026-12-24

[完整发布说明](.github/release-notes/v0.1.226.md) · 本次为 Windows PC 客户端补丁发布（基于 `main` `39ecf4d2` 本地构建），无新增 Drizzle 迁移。

- PC 登录页补齐中英双语（跟随系统/应用语言切换），聊天主界面、设置导航与设置页残余文案同步完成中英翻译。
- 修复设置窗口最大化图标状态不同步；主窗口与设置窗口改为圆角无边框并共用窗控。
- 修复 PC 小窗最大化/全屏后还原小窗按钮失效：离开小窗时保留进入前位置，还原/退出全屏时恢复宽屏尺寸。
- 修复抽屉/面板遮罩打开时顶部窗控被遮挡：新增 `--z-desk-strip` 层级并加入 z-index 阶梯门禁。
- 同步 `main` 上 0.1.225 之后的其他改动（外部 API/MCP/CLI、本地密码与 2FA、组织 RBAC、记忆复盘与 MCP 健康检查、Android UnifiedPush 与 macOS 原地更新等）；本 Release 仅上传 Windows PC 资产。
- 回滚：本版无新增 Drizzle 迁移；如遇异常可回退到 0.1.225 并恢复升级前备份。

## 0.1.225 — 2026-12-20

[完整发布说明](.github/release-notes/v0.1.225.md) · Android `versionCode 405`，无新增 Drizzle 迁移；启动时自动补齐 `chisabot_mcp_global_grants` 运行时表。

- 新增按账号与助手隔离的个人聊天侧栏面板、独立设置窗口与流式文本平滑揭示；优化空会话引导、侧栏与模型选择器交互。
- 桌面端新增独立设置窗口与快捷提问队列修复；Android 强化登录/会话隔离、应用内更新器 HTTPS 与 SHA-256 校验、NSH 深链路由。
- 服务端加固 DSH 主机租约、暂停回合恢复与电脑采集授权闸门；修复 PGlite 下 `bytea` 附件与聊天文件读取归一化。
- 回滚：本版无新增 Drizzle 迁移；如遇异常可回退到 0.1.224 并恢复升级前备份。

## 0.1.224 — 2026-12-18

[完整发布说明](.github/release-notes/v0.1.224.md) · Android `versionCode 404`，无新增数据库迁移。

- 聊天回复与设置界面第二轮重新设计，外壳、侧栏、空对话与输入区视觉刷新；新增多标签侧栏文件预览与路径复制。
- 修复记忆删除/可见性、个人来源、分享与历史导入问题；浏览器扩展修复 MV3 重连、被拦截来源外泄与紧急开关绕过等 17 项问题。
- 桌面端修复本地服务停止与代理竞态、更新器关闭死锁、配置回滚与 macOS 侧栏折叠；新增网络守卫代理（Fake-IP/Tailscale SSRF 防护）。
- 服务端修复 DSH、定时任务、容量死锁、定时器泄漏、语音 TDZ 与 CAS/租约竞态；按安全公告更新依赖。
- 回滚：本版无新增迁移；可回退到 0.1.223 并恢复备份。

## 0.1.223 — 2026-12-16

[完整发布说明](.github/release-notes/v0.1.223.md) · Android `versionCode 403`，新增 2 项索引迁移（`0078_approval_requests_indexes.sql`、`0079_dsh_runs_polling_indexes.sql`）。

- 未配置模型或外部连接目录时平滑展示空状态；长回合持久化改为两阶段提交，新增审批请求与 DSH 轮询索引及会话检索索引。
- 支持 IM 交互式审批卡片、审批策略详情与工作流门禁转发；强化设备与实时面板污点检查、请求体限流与受保护流式输出。
- 统一焦点管理、输入法组合态判定与 Base UI 标签页原语，补齐模态框焦点锁定与无障碍语义；桌面端、Android 与扩展多项体验改进。
- 回滚：本版包含索引迁移，回退到 0.1.222 前请先备份数据库；索引迁移可保留，不影响旧版本读取。

## 0.1.222 — 2026-12-12

[完整发布说明](.github/release-notes/v0.1.222.md) · Android `versionCode 402`，无新增数据库迁移。

- 修复多窗口误停新回复、草稿覆盖、历史分支同步和 Android 断线重复发送问题。
- 待办与历史分开加载，收件箱支持分页。桌面内置服务随附同版扩展，改进自托管升级失败后的恢复流程。

## 0.1.221 — 2026-12-12

全端版本 `0.1.221`，Android `versionCode 401`（继续保持 `minSdk = 26` NSH 原生聊天入口与 Release 三架构 ABI 分包）。零新增 Drizzle SQL 迁移；PC 安装外壳指纹更新为 `26d62710390c9592`（因 NSIS 升级脚本加固，Windows 从 `v0.1.220` 升级将自动执行干净重装并完整保留个人数据），客户端代码指纹更新为 `2e14c2eb51e277e3`。

- **Windows NSIS 更新 MAX_PATH 根治与 UAC / `app.asar` 占用加固（PR #785、#786）**：`pc/build/installer.nsh` 新增 `\\?\` 扩展长路径整目录清理宏，在确认 `ChisaBot.exe` 与 `resources\app.asar` 均未占用后预先裁剪历史版本遗留的无用 `dsh-experimental-inspector/lib/devtools` 目录，覆盖常规安装、UAC 提权全用户子进程与卸载失败兜底重试路径，新版卸载接管 `customRemoveFiles` 消除搬运数万小文件触发的错误码 2；`stage-local-server.js` 打包阶段默认裁剪上述无用目录并新增 185 字符相对路径硬门禁。
- **左栏运行环境展示收口与连接设置优化（PR #785）**：顶栏运行模式胶囊与左栏环境条仅在模式冲突（mismatch）时主动提示并直达 `/settings/connection`，正常态零多余占位；左栏底部 `AccountMenu` 收口为单行名称 + 桌面端静默环境微标并在弹层内嵌环境切换。
- **智能体核心设置交互重构与模型目录多池容错加固（PR #787）**：移除聊天区 `bot-core-pill` 悬浮胶囊，统一收口核心切换、就绪告警与一键恢复至设置页与 `BotCoreSelector` / `GlobalCoreSummary` / `BotCoreReadinessAlert`，并优化 `BotModelSelector` 与 `ModelPicker` 刷新与同步；服务端 `model-catalog.ts` 支持多 Key 池 401/403/429/402 自动故障切换与健康 Key 优先、Anthropic `has_more`/`after_id` 分页续拉、无密钥本地端点与 Ollama `/api/tags` 回退，管理端保存模型配置后立即失效模型目录缓存。

## 0.1.220 — 2026-12-11

全端版本 `0.1.220`，Android `versionCode 400`（继续保持 `minSdk = 26` NSH 原生聊天入口与 Release 三架构 ABI 分包；`0.1.219` 为未打标的中间开发里程碑，本次为继 `v0.1.218` 后的正式全端发布）。包含 2 项新增 Drizzle SQL 迁移（`0076_channel_search_messages.sql`、`0077_approval_session_grants.sql`）；PC 安装外壳指纹维持 `7f58ec8417a5c081`，客户端代码指纹更新为 `d6f33a6810ab886c`。

- **全站 v9.3 布局原语统一、顶部灵动岛 v7 与渲染预算门禁**：登录态全站统一收敛至 `AuthedShell → GlassShell / MonolithFrame → PageShell` 三层壳与 6 个规范交互原语，统一全仓 `z-index` 语义令牌并由 `scripts/check-arch.ts` AST 门禁（Rule 10–17）与实机 Chromium 渲染预算 E2E（`test:perf-budget`）双重锁死；重构顶部灵动岛为双层居中与高一维状态架构并修复左侧拖拽死区；将非文本流式状态隔离至叶子 store、收紧 memo 边界并在路由加载器预取关键会话数据。
- **全文/会话内检索、同帖多分支树、提示词模板与导入导出**：新增 `channel_search_messages` CJK 双字（bigram）GIN 索引检索表（迁移 `0076`），支持服务端会话内搜索、多条件过滤全局搜索与锚点窗口直达跳转；支持同帖兄弟分支树与内联 `< 2 / 2 >` 版本切换、个人斜杠提示词模板（支持变量填充）、统一开场模板、等待气泡趣味轮播文案、1:1 对话服务端导出与只读快照分享链接、ChisaBot 往返导出、Claude 历史导入工作台与群聊导出。
- **会话高可用恢复、任务中心、会话级审批与 MCP 管理升级**：完善私聊、群聊与侧边抽屉断线轮询恢复、乐观进度与中止控制、草稿记忆、分层错误边界（`ScopedErrorBoundary`）、通俗化错误文案及聊天弹窗内联 DSH 探针与一键核心恢复；任务中心晋升为独立 `/tasks` 路由（宿主机资源读取收紧为管理员权限），审批统一收口至 `/approvals` 并新增会话级授权表 `approval_session_grants`（迁移 `0077`，支持 `allow_session`）与批量审批决策栏；MCP 支持原地更新 API、双模式/批量 JSON 导入、创建请求头与保存前探测、配对 PC `stdio` 路由、内置更新保护与短事务 PostgreSQL OAuth 租约加密令牌缓存；电脑面板新增「文件」标签页与工作区上传接口，日程重构为带服务端校验预览的统一新建/编辑弹窗，合并通知/Webhook 中心并精简通用设置，IM 新增可选流式会话钩子。
- **桌面端快捷提问、Android 自动回退恢复与 MV3 浏览器伴侣扩展**：PC 桌面端新增原生悬浮快捷提问栏（Quick Ask）、全局快捷键设置与速查自定义面板，修复离线启动窗框、启动器退出与直白错误提示；Android 新增统一聊天恢复覆盖层与 NSH 原生层异常自动回退 WebView 机制，消除主框架 4xx、缺失源站与登录续期期间白屏；正式上线 Chrome / Edge MV3 浏览器伴侣扩展（支持侧边栏实时对话、右键菜单、快捷键、Closed Shadow DOM 划词工具栏、整页截图、多模态附件与侧边栏状态自愈）并接入全量类型检查与构建门禁。
- **发布构建溯源、无障碍（A11y）、安全与底层性能加固**：发布流水线新增确定性 `SHA256SUMS.txt` 与 GitHub SLSA 构建溯源证明（`actions/attest-build-provenance`）；全仓升级 Zod v4、React 19 Context/ref 语法、`.nvmrc` Node 24 单信源与 `.githooks/pre-commit` 原生提交钩子；管理端模型接口与个人媒体模型请求全面接入云元数据 SSRF 守卫，加固 WebSocket 握手头与 IM 密钥控制字符校验；新增会话前缀哈希缓存、带水位校验的记忆 LRU 缓存与 `/dream/last` 端点、收件箱附件元数据批量查询及 `agent-computer` 异步队列；全面补齐语义焦点/边框令牌、WCAG 对比度、焦点陷阱、屏幕阅读器播报与 `prefers-reduced-motion` 全局动效降级。

## 0.1.219 — 2026-12-09

全端版本 `0.1.219`，Android `versionCode 399`（继续保持 `minSdk = 26` NSH 原生聊天入口与 Release 三架构 ABI 分包）。零新增 Drizzle SQL 迁移；PC 安装外壳指纹维持 `7f58ec8417a5c081`，客户端代码指纹更新为 `c7ccabcc0b29bc61`。

- **统一 AI 回合气泡、默认隐藏思考过程与四角均匀圆角**：全仓用户与助手气泡统一为 `18px` 四角均匀圆角，彻底消除尖角与气泡外独立思考/状态挂件；新增全局「显示思考过程」设置开关（默认关闭，`localStorage` 持久化并即时跨页同步），关闭时等待首包与纯思考仅在气泡内展示极简三跳点，开启后在 AI 气泡内部顶部原地展开思考过程与冻结耗时。
- **全站统一零抖动消息页脚与悬停操作栏**：1:1 聊天、附件、群聊与侧边抽屉全面收口至 `MessageFooter`，最新消息操作栏默认隐藏（`opacity: 0`）仅在悬停/键盘聚焦/活跃反馈时淡入；时间戳恒贴气泡边沿（0px 偏移与 0px 抖动），鼠标点击按钮后自动释放焦点杜绝粘滞常显。
- **竖屏顶栏三段对称架构与常驻完整窗控**：彻底移除竖屏 `⋯` 更多菜单，改为「左 `[≡][◨]` · 中灵动岛居中防碰撞 · 右常驻 4 键同构窗控 `[切回宽屏][—][□][×]`」三段对称布局（macOS 保持左让位红绿灯 + 右 `[◨]` 与切窗键），在 `420px`/`380px` 视口及开合抽屉切换 `DesktopStrip` 时实现 0px 零跳变。
- **PC 本地静态包 `local-web` 同版本 commit 校验升级**：`stage-web-bundle.js` 将 40 位小写 commit SHA 写入 `chisabot-web-meta.json`，`local-web.js` 在同版本但服务端 `/api/version` 的 `commit` 不一致（含旧包缺失 commit）时自动切至远端加载最新前端，避免版本未升时卡在旧缓存，且重复轮询零无限刷新。

## 0.1.218 — 2026-12-09

全端版本 `0.1.218`，Android `versionCode 398`（继续保持 `minSdk = 26` NSH 原生聊天入口与 Release 三架构 ABI 分包）。零新增 Drizzle SQL 迁移；PC 安装外壳指纹维持 `7f58ec8417a5c081`（较 `v0.1.216` `c64ae67f15a8810b` 变更，从 `v0.1.216` 升级将自动提示重新安装并完整保留个人数据），客户端代码指纹更新为 `d871fcb2280c061f`。

- **全量 Bot 化提示词、人设契约与零闪烁回复裁决**：引入固定静态前缀与负向裁剪的 `PromptCompiler`、结构化 `BotPersonaConfig` 人设持久化与全渠道（Web 私聊/群聊、IM、日程、唤醒、Worker）`TurnContext` 入口归一化；新增具备 BFS 模型检验的 `ReplyGate`（静默控制值流式暂存、空承诺至多 CAS 重试 1 次）；大幅瘦身 `render_ui`、`live_panels`、`devices`、`memory` 等工具提示词并下沉为调用期错误自愈引导。
- **对话内部全气泡排版、实时状态 3 跳点与 Hark + Skyglass 卡片升级（零外壳改动）**：AI 短聊 `1–3` 拍收拢为贴字宽轻气泡（`18px → 6px` 连发粘连圆角、`6px` 间距），长文/代码/表格单向锁入 `736px` 完整气泡（零裸字铺背景）；新增文本后置 3 跳点的口语中文 `LiveStatusBubble`（800ms 最短驻留）与居顶居中防透字 `ReplyGuide`（`elevated` 护读层）；全量对话卡片统一回归 Hark + Skyglass 单层圆角质感、去除左侧彩条，群聊启用 `surfaceMode="embedded"` 防双层套娃。
- **修复 macOS 跨架构发版构建**：`.github/actions/build-pc-mac/action.yml` 安装 `runtime/dsh` 双架构依赖时改用 `--ignore-scripts` 跳过 `koffi` 跨架构回退源码编译，并显式赋予 `darwin-{arm64,x64}` `node-pty/spawn-helper` 可执行权限。

## 0.1.217 — 2026-12-08

全端版本 `0.1.217`，Android `versionCode 397`（继续保持 `minSdk = 26` NSH 原生聊天入口与 Release 三架构 ABI 分包）。零新增 Drizzle SQL 迁移；PC 安装外壳指纹由 `c64ae67f15a8810b` 变更至 `7f58ec8417a5c081`，客户端代码指纹更新为 `b6f1cc7829176979`。

- **修复正常对话误报「这段对话已被编辑」与 DSH 结账恢复加固**：修复 `CoreRoutedAgent` 流结束拆卸清空内部实例引用导致的 `executionSettled` 误判与 `projecting` 滞留问题；新增 `run-journal.reconcile()` 对账、完善断线期间停止与同回合多分段租约延续，并补充端到端 PGlite 回归测试与形式化 BFS + `fast-check` 状态机证明。
- **竖屏融合布局、灵动岛避让与输入框修复（含 PR #696）**：竖屏及窄窗模式移除独立顶栏并融入主面板、隐藏 ChisaBot 头像与商品名，保留灵动伙伴岛并按安全槽位动态居中避让；修复窄胶囊输入框占位符溢出裁剪，收敛 16px 底空隙与 736px 对话列等宽对齐。
- **桌面端本地模式、工作台 v9.3 与统一智能体核心（PR #690–#695）**：新增桌面端内置本地服务端与 VPS 一键部署/多环境迁移（DESIGN §170）、离线直进启动页、工作台 v9.3 液态玻璃与 58px 微轨、统一 AI 交互与 `CoreRoutedAgent` 智能体切换，修复 Windows 打包 PGlite 与 `runtime/dsh/node_modules` EBUSY 问题。
- **全仓架构重构与验证体系重建**：插件存储物理三层分离（Grant / Policy / Audit）、`server/src/index.ts` 纯装配入口瘦身与 `local-agents` DAG 解耦，清零旧测试与过期冗余文档并重建单信源文档、AST 架构门禁、形式化证明与核心行为测试套件。
