# ChisaBot 设计规则手册

本手册是 ChisaBot 前端现行设计规则的单一入口，供设计评审、代码评审与 `scripts/check-arch.ts` 静态门禁共同引用。规则按编号组织，评审时直接指出章节号即可要求修改；每条规则在 §15 映射到具体检查或测试。

**适用范围**：旧屏不强制重做；新改的界面必须遵守本手册；顺手修你碰到的违规，不要全站扫荡。历史设计记录见文末附录。

## 最高优先级红线（团队铁律）

> 所有的前端，都只保留一套最终的方案和样式。严禁多套方案叠加
>
> 还有。最高级别的标准，任何开发严禁多套方案多套系统叠加，必须保持整个项目统一性和简洁性。任何修复都需要基于这个原则

1. **全项目最高原则与前端单一方案硬红线（Chisa 原话，一字不差）**：上方两条原句均为最高红线：全项目严禁多套方案多套系统叠加、保持统一性和简洁性；前端只保留一套最终方案和样式。
   - 同一组件/模式只保留一套最终实现和一套样式规则；修样式直接删旧规则，严禁叠更高优先级覆盖。
   - 组件只用 `app/src/components/ui/` 唯一原语；颜色只走 `app/src/styles/tokens.css` 令牌，严禁裸 hex/rgb。
   - 禁止新建带版本号的全局样式文件（如 `xxx-v94.css`）；未经 Chisa 批准，不写前端底座重构代码；前端大改须先给 Chisa 方案与隔离环境真图获批。
2. **优先级与现行静态门禁关系**：本节优先级高于下文「旧屏不强制重做」、历史兼容或旧屏惯例等宽松表述，新改与修改界面均须先满足本节红线；本节不推翻 `tokens.css` 令牌、`ui` 原语、`scripts/check-arch.ts`（`bun run check` / `bun run check:arch`）等现行静态门禁，它们继续作为底线强制执行。
3. **生产 PR 与合并门禁**：写码线程只准推 feature 分支并用 `gh pr create` 开 PR，严禁直推/合并 `main`、严禁 `--admin`、严禁写码线程自行给 PR 打 `chisabot/local-ci` 状态、严禁自行部署生产。GitHub Actions 云 CI 因额度限制秒拒，不依赖也不加 `run-heavy-ci`；合并权唯一归属北辰 Captain，确认独立 QA 对精确完整 head SHA 打了 `chisabot/local-ci=success` 且分支最新（strict）后，仅由北辰用 `gh pr merge <N> --repo ChisaAlter/ChisaBot --merge --match-head-commit <完整head sha>` 合并。
4. **独立 QA 门禁**：只有独立 QA 验证线程（与写码线程分开、只验证不写产品功能代码）在本地 Linux 隔离环境跑完 `bun run check`、`bun run build`、`bun run test:server` 与隔离发消息链路验证（涉及 Windows 壳打包时加跑 Windows 验证）后，才有权对精确完整 head SHA 用 `gh api` 打 `context=chisabot/local-ci`（通过 `success`，不过只能 `failure` 或 `pending`）。
5. **隔离验证红线**：UI 复现、测试与截图一律在独立实例（独立端口、独立 PGlite/Postgres 数据库、独立 userData/浏览器 profile）进行；严禁在 Chisa 真实账号/真实对话里建测试数据，严禁关闭或抢占 Chisa 正在用的窗口、严禁接管鼠标键盘。

## §0 原则

1. **Calm by default**：默认安静、克制，不抢注意力；状态只在需要时出现。
2. **One product**：同一件事只保留一个入口、一种卡片、一套原语，不造平行实现。
3. **Name it, don't explain it**：控件用用户能懂的名字，不写实现说明。
4. **Plain words**：文案说人话，不用内部类名、函数名、报错栈或系统 API 黑话。
5. **Every state is designed**：加载、空、错误、禁用、进行中、成功、离线、部分成功都要有明确状态。
6. **Everyone can use it**：键盘、触屏、读屏、混合方向文本、减少动效都要可用。
7. **Borrow the feel, never the form**：借鉴交互手感与信息层级，不照搬其他产品的视觉外壳。

## §1 东西放哪

- 不新增顶栏按钮、计数徽章、新设置项、新确认框；默认值自动做好，需要撤销的给 Undo。
- 单 Bot 设置放进 Bot 面板，不散落到全局设置。
- 输入框上方是封闭白名单：只允许 `scripts/composer-slot-allowlist.json` 中登记的状态条/挂载点；新增状态条、业务卡或 Dock 必须改白名单并在评审中签字。
- 通用交互收敛到 §8 的规范原语；业务文件不得裸写 `role="switch"`、`type="range"`、原生 `<select>`、`role="dialog"` 或平行卡片壳。

## §2 颜色与令牌

- 颜色只使用 `app/src/styles/tokens.css` 的 5 层令牌；组件与业务 CSS 不写裸 hex/rgb/rgba/hsl。
- 主题为 6 套（`sky` / `aurora` / `porcelain` / `deepseek` / `claude` / `cossui`）× 浅/深两版；主题块只覆盖色相、墨色、表面与圆角，不改语义色。
- 语义色 `--sem-success` / `--sem-warn` / `--sem-danger` 与 `--task-info*` 永不随主题改写。
- hover 用 `--hover-wash` / `--hover` 等洗底令牌，accent 保持稀有；焦点环统一 `--focus`（解析为 `--accent-ring`）。
- 全矩阵对比度：主题从 `tokens.css` 的 `html[data-theme]` 块动态发现；`--ink-1..4` 在全部表面 ≥ 4.5:1；状态色在主要表面 ≥ 4.5:1；`--accent-ink` 在全部表面 ≥ 4.5:1；`--accent` 与焦点环在全部表面 ≥ 3.0:1；相邻表面可分辨度 ≥ 1.03:1（存量缺口记录在 `scripts/surface-contrast-baseline.json`，地板只能降低，改善后需运行 `bun scripts/check-arch.ts --write-surface-baseline` 收紧）。非手机断点的 `@media` 覆盖不并入基础令牌。
- 样式债棘轮：硬编码色、非阶梯圆角、`type: "spring"`、`cubic-bezier()`、`!important`、`z-index >= 45` 的裸值（含 TSX 的 `z-[...]` / `zIndex` / `!important`）按文件冻结在 `scripts/style-debt-baseline.json`，只减不增；基线带校验和，只能通过 `--write-style-debt` 降低。
- 文字角色用语义墨色别名：`--text-heading` / `--text-body` / `--text-muted` / `--text-caption` / `--text-disabled` / `--text-on-accent`（`= --ink-N` 的别名，定义于 tokens.css）；表面角色用 `--surface-card` / `--surface-panel` / `--surface-inset` / `--surface-control`。组件与页面写角色别名，不直写 `--ink-N` 字面量或 `light-dark()` 字面量；`--muted-foreground` 等 shadcn 桥接令牌已解析到 `--text-muted`。
- 几何 / 动效令牌（`--chat-content-w`、`--chat-composer-w`、`--chat-reading-*`、`--dur-*`、`--ease-*`、`--rise-*`、`--scale-*`）唯一定义于 `tokens.css`；其它样式表重定义会被 Rule 35 拦下（减少动态 / 性能模式的合法归零与白名单内的组件契约除外）。

## §3 字号与排版

- 字号只用 `--fs-12` / `--fs-13` / `--fs-14` / `--fs-16` / `--fs-20` / `--fs-24`；聊天正文用 `--chat-reading-size`（15px）与 `--chat-reading-lh`（1.65）。
- 三档字重；标题与按钮用 sentence case；数字读数加 `tabular-nums`。
- 聊天输入、搜索框、引用与预览文本必须 `dir="auto"`，支持中英阿混排。
- 使用逻辑属性（`margin-inline`、`padding-inline`、`inset-inline` 等），不写死左右方向。

## §4 圆角阶梯

- 令牌：`--r-xs` 6、`--r-8` 8、`--r-sm` 10、`--r-12` 12、`--r-md` 14、`--r-bubble` 16、`--r-lg` 20、`--r-xl` 24、`--r-pill` 999、`--r-full` 9999。
- 允许的裸圆角档位：0 / 4 / 6 / 8 / 10 / 12 / 14 / 16 / 18 / 20 / 22 / 24 / 999px / 9999px / 50%；其他值计入样式债。

## §5 间距与控件尺寸

- 4px 网格：`--sp-1` 4、`--sp-2` 8、`--sp-3` 12、`--sp-4` 16。
- 控件高度令牌：`--ctl-2xs` 24、`--ctl-xs` 28、`--ctl-sm` 32、`--ctl-md` 40、`--ctl-lg` 48。
- `Button` 尺寸变体必须落在控件阶梯上：`xs` 24（`--ctl-2xs`）、`sm` 32（`--ctl-sm`）、`default` 40（`--ctl-md`）、`lg` 48（`--ctl-lg`）、`icon-xs` 24、`icon-sm` 28（`--ctl-xs`）、`icon` 32、`icon-lg` 40；控件原语（`app/src/components/ui/*`）内不写裸 hex。
- 可点击目标不小于 24px；单指针图标按钮优先 `size="icon-sm"`（28px）或 `.touch-target` 44px 命中区。

## §6 图标

- 只用 `@tabler/icons-react`；尺寸取 `--icon-xs` 14、`--icon-sm` 16、`--icon-md` 18、`--icon-lg` 20，线宽 `--icon-stroke` 1.8，不单独设 `strokeWidth`。
- 品牌标志、图表与头像等特殊图形除外；装饰性图标加 `aria-hidden="true"`。

## §7 表面、阴影与模糊

- 只有浮层（菜单、弹窗、抽屉、提示）使用投影；普通卡片用发丝线与表面令牌。
- GPU 预算：零 `-webkit-backdrop-filter`；非 `none` 的 `backdrop-filter` 只允许受控材质白名单且 `blur <= 16px`；默认零 SVG 光学滤镜；零 `transition: all`、零布局属性 `will-change`、零顶层壳几何过渡。
- 零根级 `html[...] / body *` 通用后代选择器；零 `document.body` / `documentElement` 子树 `MutationObserver`；零 Electron `sendSync`。

## §8 组件复用表

| 场景 | 唯一原语 |
| --- | --- |
| 登录态页面壳 | `AuthedShell` → `GlassShell / MonolithFrame` → `PageShell` |
| 标签页 | `GlassTabs` / `SettingsTabs` |
| 设置行与列表 | `PageRows` + `SettingsRow` |
| 卡片 | `Card`（含 `variant="table"`） |
| 详情面板 | `DetailPanel` |
| 弹窗 / 错误 / 空态 | `Dialog` / `ErrorCard` / `EmptyState` |
| 按钮 | `Button`（含 `CopyButton`） |
| 下拉选择 | `Select`（禁止原生 `<select>`） |
| 输入 | `Input` / `Textarea`（聊天输入必须 `dir="auto"`） |
| 开关 / 复选 / 分段 | `Switch` / `Checkbox` / `Segmented` |
| 提示与通知 | `Tooltip` / `Toast` |
| 剪贴板 | `writeClipboard` / `readClipboard`（`@/lib/clipboard`） |
| 输入框上方队列 | `QueueDock`（白名单内） |

禁止回潮 `SettingRow` / `ListRow` / `.sg-segmented` / `.sg-lrow` / `.sg-srow` / `.tc-*` 废弃方言，禁止在 `app/src/components/**` 新增散落 `.css`。

## §9 交互与可访问性

- hover 揭示（`group-hover:` / `hover:` 的 opacity/visibility/display/translate/scale 等揭示属性）必须在同一 class 串（含 `cn()` 参数与模板字符串拼接）里有 `touch:` 与 `focus-visible:` / `focus-within:` 对应，避免触屏永远看不到；纯颜色变化不强制。
- 禁止原生 `<select>`；统一用 `Select` 原语。
- 聊天输入、搜索框、引用与预览文本必须 `dir="auto"`。
- 剪贴板统一走 `@/lib/clipboard`，业务文件不直接访问 `navigator.clipboard`。
- 焦点样式遵守 Rule 24：禁止 focus 边框/描边/ring；用 `--focus` 令牌与既有焦点契约。
- 表单控件静息边框满足 Rule 18；语义色与对比度满足 Rule 19 / Rule 25。
- 键盘可达、焦点可见、弹窗焦点陷阱、`aria-live` 状态播报；减少动效成对出现。

## §10 动效

- 时长只用 `--dur-1` 150ms、`--dur-2` 200ms、`--dur-3` 260ms、`--dur-exit` 150ms、`--dur-collapse` 260ms；单次动效不超过 300ms。
- 曲线只用 `--ease-out`、`--ease-in`、`--ease-std`、`--ease-spring`、`--ease-gel`；不在业务 CSS 里手写 `cubic-bezier()`。
- 不从 0 缩放：入场用 96% + fade；hover/press 120ms 只动颜色/透明度；除真实 live 状态外不循环；`prefers-reduced-motion` 成对处理。
- 弹簧动效统一走 `app/src/lib/motion.ts` 的词汇；业务组件不新增裸 `type: "spring"` 配置。

## §11 文案

- 中文为主，说人话；错误文案给出可操作下一步，不暴露内部类名、函数名、报错栈或系统 API。
- 不在中文 JSX 文本里使用单个 em dash（Rule 21）。
- 不写「稍后」「下个版本」等过程词；同一概念只用一个叫法。

## §12 状态清单

每个交互面至少检查：加载中、空态、错误（可重试）、禁用、进行中/挂起、成功、离线/重连、部分成功。状态变化用 `aria-live` 或可见文案说明，不静默失败。

## §13 响应式与窄窗

- 桌面基准 1440×900，同时检查窄窗（约 720px 与手机宽度）。
- 窄窗下输入框、工具栏、弹层不溢出、不遮挡；触屏命中区不小于 24px，优先 44px。
- 手机宽度覆盖若重声明主题令牌，必须同时通过 §2 的全矩阵对比度检查。

## §14 无障碍基线

- 所有交互控件有可访问名；图标按钮有 `aria-label`；装饰图标 `aria-hidden`。
- 弹窗/抽屉焦点陷阱与 Esc 关闭；关闭后焦点回到触发点。
- 颜色不是唯一信息载体；状态同时有文字或图标。
- 混合方向文本 `dir="auto"`；键盘操作不依赖 hover。

## §15 检查映射

| 规则 | 静态门禁 / 测试 |
| --- | --- |
| §1 布局与输入框上方白名单 | `scripts/check-arch.ts` Rule 10（PageShell）、Rule 11（废弃方言）、Rule 32（composer slot allowlist，含 `notice`/`starters` 与嵌套子节点） |
| §2 颜色、对比度、样式债 | Rule 19（语义色与对比度）、Rule 25（全矩阵皮肤对比度，主题动态发现 + `scripts/surface-contrast-baseline.json` 地板棘轮）、Rule 26（样式债棘轮 + 校验和）、`scripts/style-debt-baseline.json` |
| §3 字号与双向文本 | Rule 29（聊天输入 `dir="auto"`）、`app/tests/a11y-*.test.tsx` |
| §4 圆角阶梯 | Rule 26（非阶梯圆角计入样式债） |
| §5 控件尺寸 | Rule 31（控件尺寸令牌、Button 变体与 `ui/*` 控件原语裸 hex）、`app/tests/a11y-target-hit-areas.test.tsx` |
| §6 图标 | 评审 + `@tabler/icons-react` 约定 |
| §7 表面与 GPU 预算 | Rule 14（backdrop 预算）、Rule 15（无布局动画）、Rule 16（无通用后代选择器）、Rule 17（无全局 MO / sendSync） |
| §8 组件复用 | Rule 10–12、Rule 28（禁原生 select）、`app/tests/a11y-shell-primitives.test.tsx` |
| §9 交互与可访问性 | Rule 18（表单边框）、Rule 24（禁 focus 边框）、Rule 27（hover 揭示对应，含 `cn()`/模板与普通 `hover:`）、Rule 28、Rule 29（含 `contentEditable={false}` 豁免）、Rule 30（剪贴板 helper，含解构/别名）、`app/tests/focus-and-border-contrast.test.ts`、`app/tests/e2e/form-focus-contrast.e2e.ts` |
| §10 动效 | Rule 15、Rule 26（`cubic-bezier` / `spring` 棘轮）、`app/tests/motion.test.ts`、`app/tests/follow-spring.test.ts` |
| §11 文案 | Rule 21（中文 JSX 单 em dash）、`app/tests/admin-copy.test.ts`、`app/tests/jargon-and-errors-ui.test.tsx` |
| §12 状态 | 行为测试 + 评审 |
| §13 响应式 | `app/tests/e2e/render-budget.e2e.ts`、`app/tests/portrait-*.test.tsx` |
| §14 无障碍 | `app/tests/a11y-*.test.tsx`、`app/tests/modal-focus-containment.test.tsx` |
| 文档链接 | Rule 4（docs links） |
| 禁止正则源码守卫 | AGENTS.md Rule 7；`scripts/check-arch.ts` Rule 3（no patch guard tests） |

样式债基线只降不升：修复存量后运行 `bun scripts/check-arch.ts --write-style-debt` 降低基线；新增基线必须手工改 JSON 并在评审中可见。

## §16 UI PR 清单

- [ ] 浅色与深色都看过；涉及主题时至少抽查 `sky` 与另一套主题。
- [ ] 1440×900 与窄窗（约 720px / 手机宽度）都不溢出、不遮挡。
- [ ] 键盘可完成主路径；焦点可见；弹窗焦点陷阱与 Esc 正常。
- [ ] 触屏可完成主路径；hover 揭示有 `touch:` 与 focus 对应。
- [ ] 混合方向文本输入有 `dir="auto"`；剪贴板走统一 helper。
- [ ] 没有新增原生 `<select>`、裸 hex、非阶梯圆角、`!important`、裸 `cubic-bezier()` 或 `type: "spring"`。
- [ ] 输入框上方没有新增白名单外状态条/卡片/Dock。
- [ ] 文案说人话，无内部黑话与单个 em dash。
- [ ] 附前后截图或真实渲染证据；测试数据可复现。
- [ ] 本地通过 `bun run check`、`bun run test:arch`、`bun run test:app` 与 `bun run --filter app build`。

---

## 附录：历史设计索引

源码和迁移注释中的 `DESIGN.md §编号` 指向 2026 年 12 月 5 日归档前的设计记录。点击编号可查看当时的原文，离线可运行 `git show 3c0e90c7:DESIGN.md`。

当前实现见 [系统架构](docs/architecture.md)，开发约束见 [工程规则](AGENTS.md)。新设计直接更新对应的现行文档。

| 章节 | 当时的设计议题 |
| --- | --- |
| [§0](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L180) | 总原则 |
| [§1](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L187) | 加载与异步操作的反馈层级 |
| [§2](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L199) | 按钮状态规范（核心） |
| [§3](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L222) | 动效 |
| [§4](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L229) | 错误与空状态 |
| [§5](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L235) | 一致性 |
| [§6](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L240) | 组件用法（实现对照） |
| [§7](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L258) | 背景随时间变化（时间天空） |
| [§8](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L291) | 左右栏收起 / 展开 |
| [§9](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L313) | 统一原则（解决"拼接感"） |
| [§10](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L326) | 令牌（CSS 自定义属性） |
| [§11](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L444) | 组件 |
| [§12](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L484) | 页面模板 |
| [§13](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L496) | 页面 → 模板对照（覆盖 `app/src/routes` 全部路由） |
| [§14](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L545) | 落地建议（实现顺序） |
| [§15](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L563) | 模型平台 Magpie（2026-10-10，image glass-20261010l） |
| [§16](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L573) | 设备 / PC 节点（2026-10-10 glass-20261010m；PC 客户端界面一致性 2026-10-11 glass-20261011a） |
| [§17](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L597) | 生成式界面 json-render（2026-10-11 glass-20261011b） |
| [§18](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L604) | 布局整理与 PC 无边框窗口（2026-10-11 原型，待批准） |
| [§19](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L613) | 没有首页、没有新聊天：打开就是面对机器人（2026-10-11 原型，待批准） |
| [§20](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L620) | v3 总体设计：一行顶栏、设置/管理统一、动效令牌（2026-10-11 原型，待批准） |
| [§21](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L633) | v4：控件放在它所控制的区域里（2026-10-11 原型，待批准；详见原型目录 `DESIGN-v4.md`） |
| [§22](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L643) | 在线更新（2026-10-12 glass-20261012a；架构见 `docs/online-update.md`） |
| [§23](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L664) | 右栏：「面板 \| 计算机」两个标签（2026-10-12） |
| [§24](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L678) | 聊天中间列没有底板（2026-10-12） |
| [§25](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L687) | 输入框：一张卡 + 工具栏 + 上下文读数（2026-10-12，10-13 收紧工具栏） |
| [§26](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L716) | 工作流（2026-10-13） |
| [§27](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L725) | 一轮对话的样子：开场一句 → 结果（2026-10-13，Hark 第二 / 四轮） |
| [§28](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L738) | 品牌头像与品牌色（2026-10-13） |
| [§29](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L745) | 右栏面板：一层外壳、窄卡优先、机器人按规范做（2026-10-13） |
| [§30](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L767) | 流式回复匀速放字（2026-10-13） |
| [§31](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L778) | 聊天富预览：链接卡 · 图片一摞 · 看大图 · 文件卡（2026-10-13） |
| [§32](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L789) | 富组件：数据可视化、媒体、结构、可点、实时（2026-10-13） |
| [§33](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L822) | 手机扫码绑定（2026-10-13） |
| [§34](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L845) | 对齐、字号、间距、动效统一（2026-10-13，UI 审计） |
| [§35](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L877) | 聊天滚动：贴底不跳、上滑不拽（2026-10-13） |
| [§36](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L892) | PC 小窗模式与窄窗口整理（2026-10-13） |
| [§37](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L918) | 关弹窗要跟手：退出动画不重算毛玻璃（2026-10-13） |
| [§38](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L929) | 回答期间也能发消息 · 后台任务 · 任务卡片（2026-10-13） |
| [§39](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L974) | 计算机被接管时：不悄悄停、面板不误报（2026-10-13） |
| [§40](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L992) | 手机竖屏体验 + 安装成应用（2026-10-13） |
| [§41](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1022) | 交互跟手：一次点击不重算整页样式，打开菜单不锁整页（2026-10-13，全面性能审计） |
| [§42](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1042) | 全端同步：同一个机器人，所有设备是同一段对话（2026-10-13） |
| [§43](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1097) | 面板自己靠得住：定时刻刷新、交还即重刷、不编来源、刷新不叠刷新、重启不卡（2026-10-13，生产实测） |
| [§44](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1109) | 思考内容收起就不在页面里；删机器人连面板一起删（2026-10-13） |
| [§45](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1126) | 电脑开箱即用：默认「询问」+ PC 里提示没连上（2026-10-14） |
| [§46](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1135) | 输入框选中没有蓝色；新建机器人一步完成、一律私有、一律在服务器上（2026-10-14） |
| [§47](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1156) | 机器人资料页：简洁高效（2026-10-14） |
| [§48](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1169) | 链接卡：像 Hark 一样，一个要点开的链接一张卡（2026-10-14） |
| [§49](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1212) | IM 接入：QQ / 微信 / 飞书 / 企业微信 / 钉钉 / Telegram 接到机器人（2026-10-14） |
| [§50](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1222) | 长期记忆：机器人记住你，所有机器人共用（2026-10-14） |
| [§51](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1231) | 技能：机器人照着做的方法，按需加载（2026-10-14） |
| [§52](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1239) | 密钥保险箱：机器人能用、看不到（2026-10-14） |
| [§53](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1250) | GitHub 账号连接：机器人读你的仓库，写之前先问你（2026-10-14） |
| [§54](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1263) | 页面：机器人做的可分享网页（2026-10-14） |
| [§55](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1275) | 定时任务与提醒：对话里设，到点回到那段对话（2026-10-14） |
| [§56](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1287) | 聊天文件与图片生成：上传进工作区、文件卡、画图改图（2026-10-14） |
| [§57](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1297) | 导航收敛：一个私人助手只需要一套导航（2026-10-14） |
| [§58](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1312) | 确认卡片 + 审批偏好：有后果的事先问你，你说了算（2026-10-14） |
| [§59](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1352) | 生图模型、识图模型：在模型设置里配，每个人可以换成自己的（2026-10-15） |
| [§60](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1367) | 成熟度 1：额度用完不再整天不能用、报错说人话、部署时不白屏（2026-10-15） |
| [§61](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1397) | 备用模型：主模型用不了时按管理员排好的顺序换，并且告诉你（2026-10-15） |
| [§62](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1423) | 设备编码工具 · 完全访问 · 服务器节点（2026-10-15） |
| [§63](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1436) | 成熟度 2：新朋友第一次用——只填名字就能建机器人、空聊天告诉你能问什么（2026-10-15） |
| [§64](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1450) | 频道聊天：刷新 / 切后台 / 换设备都接着看正在写的回答（2026-10-15） |
| [§65](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1464) | 账号：邀请朋友、各用各的（2026-10-15） |
| [§66](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1479) | 本地 agent 与权限档位：只读 / 工作区 / 完全访问，把活儿交给电脑上的 Claude Code（2026-10-15） |
| [§67](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1503) | 重新生成 / 编辑后重发：服务器截断，所有设备一致（2026-10-15） |
| [§68](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1524) | 只有一套聊天：机器人聊天都在频道聊天里（2026-10-15） |
| [§69](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1556) | 对话像发短信：先答、短气泡、不讲怎么查的（2026-10-15，Hark 第五轮） |
| [§70](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1577) | 干活卡：机器人干活时一行看到它在做什么（2026-10-15，Hark 第五轮） |
| [§71](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1600) | 成熟度 3：非聊天页面——待处理、找不到、手机上的分段按钮（2026-10-15） |
| [§72](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1631) | 商品 / 地点推荐：带图的卡片网格（2026-10-15，Hark 第五轮） |
| [§74](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1644) | 功能精简：新版本前隐藏用不到的功能，新建机器人只剩两格（2026-10-16） |
| [§75](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1672) | 干活卡在原位：实时步骤 → 结束收成一行；以卡片收尾的回答（2026-10-16，Hark 第六轮） |
| [§76](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1693) | 文档卡：长总结不进长气泡；提示词第三版（2026-10-16，Hark 第六轮） |
| [§77](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1713) | 右栏面板像 Hark：搭建时写在做哪一步、来源一行、一项不拆行、两个磁贴 + 两块（2026-10-16，Hark 第六轮） |
| [§78](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1737) | 等待的那几秒：上下文读数不像加载圈、一句话后的小点、换字不叠字、手机上的回到底部（2026-10-16，Hark 第六轮） |
| [§79](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1751) | 空聊天也有「计算机」（2026-10-16） |
| [§80](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1760) | Android 原生版：Kotlin + Compose，核心原生、其余网页兜底（2026-10-16） |
| [§81](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1782) | 机器人资料一张表 + 圆形头像：新建和编辑同一个表单；上传 / 表情 / 首字（2026-10-16） |
| [§82](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1841) | 按钮里的字居中、干活卡上下留白：全站对齐审计（2026-10-16） |
| [§83](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1882) | 打开对话落在最新一条、不跳；切机器人秒开（2026-10-16） |
| [§86](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1925) | Android 原生第二轮：确认卡片、附件、停止、重新生成 / 编辑、设置基础（2026-10-16） |
| [§88](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1954) | 每个机器人记住我的操作状态；消息不再往回跳（2026-10-16） |
| [§89](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L1984) | 「模型老断」：断线不冤枉模型，长命令不断流，部署不截断（2026-10-16） |
| [§90](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2009) | 中途说明文字收进干活卡；断线重接不再把同一段话写两遍（2026-10-16） |
| [§91](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2033) | PC 本机小窗口无边框、圆角、只有一道边（2026-10-16） |
| [§92](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2067) | 窄窗口里输入框两边也留白（2026-10-16） |
| [§93](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2096) | 简单回合不出干活卡、开场一句收进卡片、不画空气泡、做完的一轮下面不留空（2026-10-16） |
| [§94](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2118) | 5 分钟内连续发消息不翻页上跳（2026-10-16） |
| [§95](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2167) | 浏览器多标签 + 收藏夹（2026-10-16） |
| [§96](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2208) | 浏览器暗色图标 + 外侧去掉标签 + 放大页重排（2026-10-16） |
| [§97](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2258) | 设置重新整合 + 设置搜索 + 输入框权限（请求批准 / 完全访问）（2026-10-16） |
| [§98](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2303) | 切回机器人页不刷新：一个外壳，聊天离开时留着（2026-10-17） |
| [§99](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2352) | 云端浏览器卡死保护 + 已删除机器人的浏览器（2026-10-17） |
| [§100](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2382) | 原生下拉框能选、回合不再静默结束（2026-10-17） |
| [§101](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2413) | 真实任务验收修复：工具打到对的机器人、备用模型、定时任务的确认、步数收尾、Python、后台确认卡片（2026-10-18） |
| [§102](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2523) | 机器人自己电脑上的长命令：前台超时最多 600 秒（2026-10-18） |
| [§103](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2555) | 模型网关的版本与更新：一张卡、两个按钮（2026-10-19） |
| [§104](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2581) | 接管后点不动、滚不动：把「屏幕连上了」和「谁有控制权」分开（2026-10-19） |
| [§106](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2625) | 拖右栏把手时对话记录被推走、底部多出一整屏空白（2026-10-20） |
| [§107](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2665) | 连续补话与停止：完整回合跨前端工具接力（2026-10-20，CB-086） |
| [§108](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2677) | 聊天可靠性：节点身份、持久暂停与请求期限（2026-10-21，CB-087） |
| [§109](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2687) | 右栏面板能自己看数：直连数据源、看板平铺、卡片菜单（2026-10-22） |
| [§110](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2714) | 「1 个问题」点进对话无处可答，答不了的还永远清不掉（2026-10-22） |
| [§111](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2729) | Word（.docx）文件在线预览（2026-10-25，CB-089） |
| [§112](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2738) | 对话里的选项卡片：选完就定（2026-10-25，CB-090） |
| [§113](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2746) | 机器人资料页「文件与页面」（2026-10-25，CB-092） |
| [§114](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2754) | 右栏面板栏头「＋」新建与预设轮换（2026-10-25，CB-094） |
| [§115](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2761) | 账号连接页分标签（全部 / 连接 / 登录信息 / 密钥）（2026-10-25，CB-095） |
| [§116](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2768) | 机器人之间的往来锚点卡（2026-10-25，CB-093） |
| [§117](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2775) | 多用户管理与管理员账户体系（2026-10-26，CB-096） |
| [§118](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2785) | 知识库、Skills、MCP 后台统一配置（2026-10-26，CB-097） |
| [§119](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2798) | 主题系统重做提案（2026-10-29，待小爱批准） |
| [§120](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2807) | 管理员在对话里添加自定义 MCP 服务器（2026-11-04） |
| [§121](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2817) | 机器人的自我地图（2026-11-04） |
| [§122](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2825) | 桌面端改名 ChisaBot 与升级迁移（2026-11-04） |
| [§123](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2836) | 气泡只要正文，胶囊只在干活时出现（2026-11-04） |
| [§124](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2848) | 到点触发的行折叠：给模型的脚手架收进「详情」（2026-11-04） |
| [§125](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2858) | 车队模型审计：机器人评估每个 bot 的模型配得对不对（2026-11-04） |
| [§126](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2868) | 输出契约：每种 AI 输出在每个界面都有明确归宿（2026-11-04） |
| [§127](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2881) | 右栏任务：一项一卡（2026-11-10） |
| [§128](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2903) | 未知操作核对与邮箱发信设置（2026-11-10） |
| [§129](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2911) | 连续输入、恢复与任务可达性（2026-11-11） |
| [§130](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2923) | 右栏任务原位交互与卡片质感（2026-11-11） |
| [§131](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2934) | 预设艺术壁纸图库与分类切换（2026-11-11） |
| [§132](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2941) | 智能体提供方、子代理调用与 Bot 工具派发（2026-11-11） |
| [§133](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2952) | 动态布局与弹窗状态稳定性（2026-11-14） |
| [§134](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2961) | 任务中心四列看板与本地 Markdown 双向协同（2026-11-15） |
| [§135](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2969) | 多图与多卡片错落扇形牌组展示（2026-11-16） |
| [§136](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2979) | 全域协同安全护栏与多端原生融合（2026-11-16） |
| [§137](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2989) | 桌面端内置本地前端与版本高者优先加载（2026-11-16） |
| [§138](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L2997) | 输入框悬浮可拖拽调整与收展、小窗切换动画（2026-11-17） |
| [§139](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3008) | 左栏收敛：收起态单条玻璃列与展开态去分组标签（2026-11-18） |
| [§140](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3019) | 外观模型：模式 × 皮肤 × 背景（2026-11-19，CB-134） |
| [§141](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3030) | 右边缘「面板」把手接入液态玻璃材质（2026-11-19，CB-138） |
| [§142](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3038) | 弹出面板与窗口按钮条的材质收口（2026-11-19，CB-139） |
| [§143](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3046) | 主题族：双槽独立、seed 派生令牌（2026-11-19，CB-140） |
| [§144](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3058) | ProkBot 全量对标：多端 AI 交互体验与底座加固（2026-11-19，CB-142） |
| [§145](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3068) | 右栏任务底色收口与全站文本可读性统一优化（2026-11-20） |
| [§146](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3076) | 账号菜单减负、统一「版本与更新」页与设置导航五组重组（2026-11-20） |
| [§147](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3089) | 全站弹窗、菜单、抽屉与浮层统一接入玻璃材质与深浅色通道（2026-11-20） |
| [§148](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3096) | 窗口拉伸保留磨砂玻璃与液态玻璃拉伸暂停（2026-11-20） |
| [§149](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3103) | 回复中途阶段感知实时插话与前后端全链路丝滑优化（2026-11-20） |
| [§150](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3120) | PC 右上角窗口控制键恢复磨砂玻璃角托与高对比图标保护（2026-11-21） |
| [§151](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3131) | 聊天思考胶囊玻璃质感统一、底部锚定不漂移、快照顺序保护与工具只读失败收敛（2026-11-22） |
| [§152](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3149) | PC 独立更新进度窗口极简改版（2026-11-22） |
| [§153](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3160) | 桌面端全面流畅度治理、Windows 小窗原子落位与竖屏面板零回跳（2026-11-22） |
| [§154](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3178) | 主题、背景画布与纯 CSS 材质四轴重设计（2026-11-23） |
| [§155](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3200) | 六套深度定制主题体系（默认天空星空 / 极光 / 青花瓷 / DeepSeek / Claude / coss ui）（2026-11-24） |
| [§156](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3221) | 场景化模型路由（2026-11-28） |
| [§157](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3267) | 场景路由的管理员面：Dry-run、决策日志与白盒工作台 UI（2026-11-28） |
| [§158](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3301) | 默认实时插话、1A 全列宽文档流、2A 单回合过程槽与思考转圈根治（2026-11-28） |
| [§159](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3333) | ChisaBot Chrome / Edge 浏览器伴侣扩展与全端浏览器实时预览大卡（2026-11-28） |
| [§160](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3354) | 侧栏搜索界面信任根治：键盘高亮、可见角色、群聊深链、分页外头像与防抖取消（2026-12-01，CB-157） |
| [§161](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3367) | 聊天与生成式界面图片占位与退化统一状态机（2026-12-01） |
| [§162](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3389) | 一对一聊天消息时间戳、零迁移精确回填与零跳动底部元信息条（2026-12-01，CB-160） |
| [§163](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3410) | 面板级模型覆盖、无 ALS 透传、审计与不可用自动回退（2026-12-02，CB-088） |
| [§164](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3432) | 深度体验治理、PC 窗口边界、状态直驱渲染与仓库解耦守护（2026-12-04） |
| [§165](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3454) | 任务中心主动治理门、暂缓观察与晨报摘要（2026-12-04，CB-161） |
| [§166](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3474) | 全量设置与管理台架构及界面重设计（2026-12-04） |
| [§167](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3493) | 左边栏一体化整卡与收起态顶栏融合浮岛（2026-12-04） |
| [§168](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3506) | 聊天双轨气泡、出版级 Markdown 排版与页脚按需展开思考过程（2026-12-05） |
| [§169](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3521) | 工作区空间玻璃重设计、透明顶栏与顶部灵动伙伴岛（2026-12-05） |
| [§170](https://github.com/ChisaAlter/ChisaBot/blob/3c0e90c713b0c25be5119db1b9d17d37aee91fd8/DESIGN.md#L3537) | 桌面端本地模式、VPS 一键自动部署、多环境切换与本地数据迁移（2026-12-05） |
