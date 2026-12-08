# Changelog

本项目正在进行架构重构与文档重建；`v0.1.216` 及之前版本的历史变更记录可在 Git 历史与 [GitHub Releases](https://github.com/ChisaAlter/ChisaBot/releases) 查阅。

## Unreleased

## 0.1.217 — 2026-12-08

全端版本 `0.1.217`，Android `versionCode 397`（继续保持 `minSdk = 26` NSH 原生聊天入口与 Release 三架构 ABI 分包）。零新增 Drizzle SQL 迁移；PC 安装外壳指纹由 `c64ae67f15a8810b` 变更至 `7f58ec8417a5c081`，客户端代码指纹更新为 `b6f1cc7829176979`。

- **修复正常对话误报「这段对话已被编辑」与 DSH 结账恢复加固**：修复 `CoreRoutedAgent` 流结束拆卸清空内部实例引用导致的 `executionSettled` 误判与 `projecting` 滞留问题；新增 `run-journal.reconcile()` 对账、完善断线期间停止与同回合多分段租约延续，并补充端到端 PGlite 回归测试与形式化 BFS + `fast-check` 状态机证明。
- **竖屏融合布局、灵动岛避让与输入框修复（含 PR #696）**：竖屏及窄窗模式移除独立顶栏并融入主面板、隐藏 ChisaBot 头像与商品名，保留灵动伙伴岛并按安全槽位动态居中避让；修复窄胶囊输入框占位符溢出裁剪，收敛 16px 底空隙与 736px 对话列等宽对齐。
- **桌面端本地模式、工作台 v9.3 与统一智能体核心（PR #690–#695）**：新增桌面端内置本地服务端与 VPS 一键部署/多环境迁移（DESIGN §170）、离线直进启动页、工作台 v9.3 液态玻璃与 58px 微轨、统一 AI 交互与 `CoreRoutedAgent` 智能体切换，修复 Windows 打包 PGlite 与 `runtime/dsh/node_modules` EBUSY 问题。
- **全仓架构重构与验证体系重建**：插件存储物理三层分离（Grant / Policy / Audit）、`server/src/index.ts` 纯装配入口瘦身与 `local-agents` DAG 解耦，清零旧测试与过期冗余文档并重建单信源文档、AST 架构门禁、形式化证明与核心行为测试套件。
