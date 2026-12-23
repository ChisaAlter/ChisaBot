# 自托管预构建镜像与更新通道

本文档补充 [docs/deploy.md](deploy.md) 与 [docs/online-update.md](online-update.md)，覆盖预构建镜像、最低配置、离线/内网与更新器通道。

## 1. 预构建镜像（PLAT-05）

`.github/workflows/docker-image.yml` 在推送 `v*` 标签（或手动运行）时构建多架构镜像并推送到 GHCR：

- `ghcr.io/chisaalter/chisabot:vX.Y.Z`
- `ghcr.io/chisaalter/chisabot:latest`
- `ghcr.io/chisaalter/chisabot:sha-<commit12>`

镜像使用 `docker buildx` 构建 `linux/amd64` 与 `linux/arm64`，附带 SBOM 与 Provenance；配置 `SERVER_RELEASE_SIGNING_KEY`（Ed25519 私钥 PEM）时同时生成并签名 `release.json`（含 `version` / `tag` / `commit` / `imageDigest`），作为工作流产物并在 Release 已存在时附加到 Release。

### 快速开始（3 条命令）

```sh
cp deploy/.env.example deploy/.env   # 填写 KEY_ENCRYPTION_KEY、模型密钥等
docker compose --env-file deploy/.env -f deploy/compose.yaml pull
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d
```

> `deploy/compose.yaml` 由运维线程维护；默认镜像引用为 `ghcr.io/chisaalter/chisabot:${CHISABOT_VERSION:-latest}`，本地源码构建可通过 `CHISABOT_IMAGE=local/chisabot:latest` 或 `--build` 保留。

公网网关 `deploy/public/compose.yaml` 的 `auth` 服务默认拉取同一 GHCR 镜像（`pull_policy: missing`），不再要求先本地构建 `local/chisabot:latest`；需要源码构建时在仓库根目录执行 `docker compose -f deploy/public/compose.yaml build auth` 或设置 `CHISABOT_IMAGE=local/chisabot:latest`。

### 最低配置

| 部署方式 | CPU | 内存 | 磁盘 | 说明 |
| --- | --- | --- | --- | --- |
| 预构建镜像（推荐） | 2 核 | 4 GB | 20 GB | 无需本地编译；arm64 服务器/Apple Silicon 可用 |
| 源码构建 / 更新器完整构建 | 2 核 | 6 GB（`FULL_BUILD_MEMORY=6g`） | 12 GB 可用 | 首次构建 15–30 分钟；小内存机器设 `FULL_BUILD_MEMORY=3g` 并加 swap |

- 宿主机需 Docker Engine + Compose v2；更新器另需 Python 3.6+、git、flock、curl、OpenSSL 1.1.1+（用于发布清单验签）。
- 备份轮换依赖宿主机 Node >= 24.9（`CHISABOT_DSH_NODE`），缺失时 DSH 备份会被跳过。

### 离线 / 内网

- 在可联网机器拉取并导出：`docker pull ghcr.io/chisaalter/chisabot:vX.Y.Z && docker save ... | gzip > chisabot.tar.gz`；内网 `docker load < chisabot.tar.gz` 后设置 `CHISABOT_IMAGE=ghcr.io/chisaalter/chisabot:vX.Y.Z`。
- 更新器离线模式：`GITHUB_FETCH=off`，由发布者 `git push` 到本机 `mirror.git`（含 `refs/tags/v*`），并把 `release.json` 放到 `/opt/chisabot-updater/releases/<tag>.json`。

## 2. 更新通道与发布清单校验（PLAT-06）

`deploy/updater/chisabot-updater.py` 支持在 `/opt/chisabot-updater/config.env` 配置：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `CHISABOT_UPDATE_CHANNEL` | `stable` | `stable`：最新 `vX.Y.Z` 正式标签；`beta`：含预发布的最新 `v*`；`edge`：跟踪 `main`（原行为） |
| `RELEASE_PUBKEY_FILE` | `/opt/chisabot-updater/release-pubkey.pem` | Ed25519 公钥 PEM；存在时强制校验 `release.json` 签名与 commit/tag 绑定，校验失败拒绝更新 |
| `RELEASE_MANIFEST_URL` | GitHub Release 资产 `release.json` | 自定义清单地址模板，支持 `{repo}` / `{tag}` |
| `RELEASE_MANIFEST_FILE` | 空 | 本地清单文件（离线/内网） |

行为说明：

- 更新器拉取 `main` 与 `refs/tags/v*`；`stable`/`beta` 按语义化版本选择目标标签并解析其 commit，再交给 `update.sh --target <commit>`（`update.sh` 的 commit 校验保持不变）。
- 若镜像里没有任何 `v*` 标签，`stable`/`beta` 会回退到 `main` 并在状态里给出 `release_tag_missing` 提示；`edge` 始终跟踪 `main`。
- 配置公钥后，`release.json` 必须通过 OpenSSL Ed25519 验签，且 `commit`/`tag` 与标签一致；否则状态显示 `release_manifest_invalid` 并拒绝更新。未配置公钥时显示 `release_pubkey_missing` 提示（兼容旧部署）。
- 发布清单中的 `imageDigest` 会在更新任务成功后校验新镜像的 `RepoDigests`（本地构建镜像无 registry 摘要时跳过；registry 镜像摘要不一致则任务标记失败）。
- 状态文件 `spool/state/state.json` 新增 `channel`、`tag`、`release`、`releaseVerified`、`releaseError`、`imageDigest` 字段，供管理后台展示。
- 回滚仍使用 `rollback.sh` 回到上一版镜像；如需回滚到指定历史版本，可临时把 `CHISABOT_UPDATE_CHANNEL=edge` 并配合 `deploy-serial.sh` 指定 commit，或直接使用 `cutback.sh --tag`。

### 发布清单签名

```sh
# 生成并签名（CI 使用 SERVER_RELEASE_SIGNING_KEY）
node pc/scripts/sign-server-release.js \
  --out release.json --key release-key.pem \
  --tag v0.1.225 --version 0.1.225 --commit <40位sha> \
  --image ghcr.io/chisaalter/chisabot@sha256:... --image-digest sha256:...

# 校验
node pc/scripts/sign-server-release.js --verify --manifest release.json --pubkey release-pubkey.pem
```

公钥 `release-pubkey.pem` 放到 `/opt/chisabot-updater/release-pubkey.pem`（root 644）；私钥仅存于 CI Environment Secret，不进入仓库。
