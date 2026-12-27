# i18n 进度说明

本文记录 ChisaBot 网页应用（`app/`）的 i18n 现状。字典以简体中文（`zh-CN`）为源，英文（`en`）按键类型对齐，缺键会在 typecheck 阶段报错；`bun run check:i18n`（`bun run check` 的一步）校验两份字典的键一致、无空值、无未知静态引用。

## 现状（已完成）

- `app/src/lib/i18n/messages/zh-CN.ts` 与 `en.ts`：两份字典各 **2708** 个键，键集合完全一致。
- `en.ts` 中仍有 51 个值含中文，均为设置页的**搜索关键词**（如 `settings.page.general.keywords`），属有意保留，方便中文输入检索英文界面。
- 语言检测顺序：已保存偏好（`localStorage["chisabot.locale"]`）→ 浏览器语言（`en*` → `en`，`zh*` → `zh-CN`）→ `zh-CN`。
- 持久化与 `<html lang>`：`setLocale()` 写入偏好并更新 `document.documentElement.lang`；`installLocale()` 在启动时注入并跨标签页同步；`app/index.html` 在首屏前应用已保存语言。
- 设置开关：设置 → 常规 → 语言（`LanguagePreference`），已进设置注册表与搜索。
- `Intl` 格式化：`relative-time.ts` 与 `formatNumber()` 跟随当前语言。
- 页面标题：`pageHeadKey()` + `RouteAnnouncer` 在切换语言时更新 `document.title`。
- 门禁：`bun run check:i18n` 检查缺键/多键/空值/未知静态键。

## 仍保留中文的非应用界面

- 服务端错误文案（`server/src/**`）、独立登录网关页面（`deploy/public/auth-web/login.html`）、PWA manifest 的 `lang`、桌面/Android 原生字符串仍以中文为主。
- 英文 README、法律与帮助文档见 `docs/legal/*`、`docs/help/en/*`、`README.en.md`。

## 新增翻译的流程

1. 在 `app/src/lib/i18n/messages/zh-CN.ts`（源）添加键，并在 `en.ts` 加对应英文值。
2. React 组件用 `const t = useT()` 与 `t("namespace.key", { param })`；模块级辅助函数用 `t("...")`。
3. 路由标题用 `pageHeadKey("page.key")`；设置项元数据按 `app/src/lib/settings/i18n.ts` 的约定添加 `settings.page.<id>.*` 或 `settings.item.<pageId>.<itemId>.*`。
4. 运行 `bun run check:i18n`（或 `bun run check`），并按需扩展 `app/tests/i18n.test.ts` / `app/tests/i18n-ui.test.tsx`。
