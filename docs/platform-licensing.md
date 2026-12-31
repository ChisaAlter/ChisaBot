# 平台分发许可与合规清单（PLAT-11）

`docs/THIRD_PARTY_NOTICES.md` 由文档线程维护；本文件列出平台分发需要补充的条目与依据，供合并时同步。

## 1. 需要加入 THIRD_PARTY_NOTICES 的条目

| 组件 | 版本 | 许可证 | 分发位置 | 说明 |
| --- | --- | --- | --- | --- |
| `@deepseek-ai/libreoffice-kit` | 0.1.5 | MPL-2.0 | PC 安装包 `app.asar` 内 `local-server/runtime/dsh/node_modules/@deepseek-ai/libreoffice-kit` | 纯 JS 适配层；源码：https://github.com/deepseek-ai/dsh-libreoffice-kit |
| `@deepseek-ai/libreoffice-kit-win32-x64` | 0.1.5 | MPL-2.0 | Windows PC 安装包 `resources/node_modules/@deepseek-ai/libreoffice-kit-win32-x64` | 内含 LibreOffice 引擎与第三方声明（见包内 `NOTICE`/`LICENSE`/`sources`） |
| `@deepseek-ai/libreoffice-kit-darwin-arm64` | 0.1.5 | MPL-2.0 | macOS arm64 安装包 `Contents/Resources/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64` | 同上 |
| `@deepseek-ai/libreoffice-kit-darwin-x64` | 0.1.5 | MPL-2.0 | macOS x64 安装包 `Contents/Resources/node_modules/@deepseek-ai/libreoffice-kit-darwin-x64` | 同上 |
| `@deepseek-ai/libreoffice-kit-win32-arm64` | 0.1.5 | MPL-2.0 | 可选（当前未构建） | 同上 |
| `@deepseek-ai/libreoffice-kit-wasm` | 0.1.5 | MPL-2.0 | 可选回退包（目标原生包存在时已裁剪） | 同上 |
| LibreOffice（引擎） | 随 libreoffice-kit 打包 | MPL-2.0 | 随上述原生包分发 | 需保留包内 `LICENSE`/`NOTICE`，并提供对应源码获取方式（LibreOffice core 源码与 libreoffice-kit 仓库） |
| `@deepseek-ai/dsh` 及 `@deepseek-ai/dsh-*` | 0.2.2-rc.1 | 以发布包内声明为准（需逐包核对） | 服务端镜像与 PC 本地服务端 | 当前为预发布（RC）版本；发布说明/风险清单应记录，跟踪稳定版升级 |

MPL-2.0 合规要点：

- 保留受覆盖文件的许可证与版权声明（安装包内已随 npm 包保留 `LICENSE`/`NOTICE`）；
- 若修改了 MPL 覆盖文件，需公开修改后的源码；
- 在第三方声明中提供源码获取方式：`https://github.com/deepseek-ai/dsh-libreoffice-kit` 与 LibreOffice 官方源码地址。

## 2. DSH 预发布依赖

- `runtime/dsh/package.json` 中 `@deepseek-ai/dsh*` 均为 `0.2.2-rc.1`。建议在发布说明中标注「依赖上游 RC」，并在上游发布稳定版后升级回归；CI 可增加许可证/SBOM 扫描（如 `syft`、`license-checker`）作为后续项。

## 3. 建议的自动检查（后续）

- 发布流水线生成 SBOM 并随 Release 资产提供；
- 对 `runtime/dsh` 与 `pc` 依赖运行许可证扫描，发现 MPL/LGPL/AGPL 等需署名或源码提供的许可证时阻断或提示。
