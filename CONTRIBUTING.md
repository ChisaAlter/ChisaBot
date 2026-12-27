# 贡献指南

感谢你愿意改进 ChisaBot。本文说明开发环境、提交规范、验证要求与许可约定。

## 1. 行为准则

参与项目即表示同意遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 2. 开发环境

- **Bun** `1.3.14`
- **Node.js** `>= 24.9`（DSH 运行时与桌面端打包）
- **PostgreSQL**（启用 `pgvector`）或 PGlite（本地/测试）

```sh
bun install --frozen-lockfile --omit=peer --linker hoisted
(cd agent-computer && bun install --frozen-lockfile --omit=peer)
npm ci --prefix runtime/dsh
# 桌面端测试/打包时
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --prefix pc
```

本地开发与 PGlite 路径见 [README.md](README.md) 与 [docs/deploy.md](docs/deploy.md)。

## 3. 分支与提交

- 从 `main` 切出主题分支：`fix/...`、`feat/...`、`docs/...`、`chore/...`。
- 提交信息使用祈使句，说明改了什么与为什么；一个提交聚焦一件事。
- 不要提交密钥、个人路径、`.env`、数据库文件或临时脚本。
- 仓库内置 `.githooks/pre-commit` 会对暂存文件运行 Biome 与架构门禁；如未启用，执行 `git config core.hooksPath .githooks`。

## 4. 验证要求

提交 PR 前在本地运行：

```sh
bun run check          # 7 步并行：typecheck、Biome lint、AST 架构门禁、i18n、版本一致性、泄漏扫描、数据格式（见 scripts/run-check.ts）
bun run test:app       # 前端测试
bun run test:server    # 服务端测试（或相关子集）
bun run --filter app build
```

涉及以下领域时请补充对应测试与文档：

- 审批、并发锁、鉴权状态机：补形式化/属性测试（`bun run test:formal`）。
- 数据库 schema/迁移：更新迁移、运行时表与数据格式记录（`bun run check:data-format`）。
- 用户可见行为：补行为测试，不削弱或删除既有测试。
- 配置项：同步 [docs/configuration.md](docs/configuration.md) 与 `.env.example`（由对应维护者更新）。
- 第三方代码/资源：更新 [docs/THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md) 与 [NOTICE](NOTICE)。

## 5. PR 规范

- 标题简洁描述变更；描述中说明背景、方案、验证命令与结果、风险与回滚方式。
- 关联 Issue（如有）；UI 变更附截图或录屏（去掉隐私）。
- 保持改动局部化，避免混入无关格式化或重构。
- 文档与代码不一致时，以代码与测试为准并同步修正文档。
- 维护者会按标签与领域分诊；请响应评审意见，必要时补充测试。

## 6. 许可与贡献授权

- 项目以 [MIT License](LICENSE) 开源。
- 你提交的贡献按 MIT License 授权；你确认拥有提交内容的版权或已获得授权。
- 如引入第三方代码、资源或数据集，请在 PR 中注明来源与许可证，并更新 `docs/THIRD_PARTY_NOTICES.md` / `NOTICE`；不要引入与项目许可不兼容的代码。
- 对于需要双许可或闭源分发的贡献，维护者可能要求签署额外的贡献者许可协议（CLA）；届时会在 PR 中说明。
- 品牌名称、Logo 与视觉资产不随代码许可授权，见 [NOTICE](NOTICE)。

## 7. 文档贡献

- 用户文档放在 `docs/help/`，运维/发版文档放在 `docs/`，法律模板放在 `docs/legal/`。
- 使用清晰、简洁的中文；术语与界面保持一致（如「机器人」「会话」「设置」）。
- 不要伪造命令输出、测试结果或公司/联系人信息；占位信息用 `[占位]` 标注。

## 8. 安全问题

请勿在公开 Issue 或 PR 中披露未修复漏洞；按 [SECURITY.md](SECURITY.md) 私密报告。

## 9. 联系方式

- 问题与建议：GitHub Issues（需仓库启用）
- 支持：[SUPPORT.md](SUPPORT.md)
- 行为准则问题：[行为准则联系邮箱占位]
