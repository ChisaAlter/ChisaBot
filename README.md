<p align="center">
  <img src="docs/images/logo.png" width="132" height="132" alt="ChisaBot 标志">
</p>

<h1 align="center">ChisaBot</h1>

<p align="center"><b>中文、自托管、可配置模型的 AI 助手平台。</b><br>网页 · Windows / macOS PC 客户端 · Android 客户端。</p>

> 当前仓库正处于项目级架构清理与文档重建阶段，完整架构与部署文档将在业务重构收口后统一发布。

## 快速开发

依赖：Bun 1.3.14、Node.js >= 24.9、PostgreSQL（pgvector）。

```sh
bun install --frozen-lockfile --omit=peer --linker hoisted
npm ci --prefix runtime/dsh
cp .env.example .env
bun run check
bun run dev
```

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `app/` | Web 前端界面 |
| `server/` | 服务端 API、会话运行、权限审批与工具网关 |
| `shared/` | 跨端共享类型与协议 |
| `runtime/dsh/` | DSH 会话内核运行时 |
| `agent-computer/` | 云端浏览器、工作区与命令工具 |
| `browser-extension/` | 浏览器配套扩展 |
| `pc/` | Windows / macOS 桌面客户端（Electron） |
| `android/` | Android 客户端 |
| `examples/zh-CN/` | 默认内置中文租户配置 |
| `deploy/` | 容器部署、认证网关与更新器配置 |

## 许可

基于 [MIT License](LICENSE) 开源；第三方组件与源码致谢见 [THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md)。
