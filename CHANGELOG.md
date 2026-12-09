# Changelog

本项目正在进行架构重构与文档重建；`v0.1.216` 及之前版本的历史变更记录可在 Git 历史与 [GitHub Releases](https://github.com/ChisaAlter/ChisaBot/releases) 查阅。

## Unreleased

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
