# ChisaBot, whole, in one container.
#
# WHAT THIS IS FOR. Everything a laptop runs, minus the database, in one image on one port. Deploy it
# anywhere that runs a container and you get what `scripts/start.sh` gives you locally: the app, the
# API, and a browser the Bots can drive.
#
# WHAT IS NOT HERE, AND WHY.
#
#   PostgreSQL. A container filesystem does not survive a redeploy and the audit trail is the
#   product. `DATABASE_URL` points at a managed instance, which is one click on every platform this
#   is meant to run on.
#
#   The supervisor. It exists to give each Bot its own container, which needs a Docker socket, which
#   no serverless container platform permits. Without it every Bot shares the browser below, exactly
#   as they do on a laptop with no supervisor configured. Per-Bot isolation is A6.
#
# Chromium comes from Playwright's own installer, but the final image is not Playwright's all-browser
# image. The installed build is the version `agent-computer/package.json` declares — read from that
# file, not a second number kept beside it, because the manual pair already drifted once: a bump of
# the package alone shipped an image whose agent-computer asked for a Chromium the layer never had
# and the computer answered every screenshot with "Executable doesn't exist" until rebuilt.

FROM node:24.18.1-bookworm-slim@sha256:235600a8101ab264e117b1768e925532262668dc9b581ef1dd7d96ced463b8e7 AS node-toolchain
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun-toolchain

FROM node-toolchain AS dsh-deps
WORKDIR /runtime/dsh
COPY runtime/dsh/package.json runtime/dsh/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391 AS base

# The Bun image digest pins the amd64/arm64 release bytes, including if its tag changes.
# Keep Bun and global installs readable by the runtime's unprivileged user.
ENV BUN_INSTALL=/usr/local
ENV PATH="/usr/local/bin:${PATH}"
ENV DEBIAN_FRONTEND=noninteractive
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY --from=node-toolchain /usr/local /usr/local
COPY --from=bun-toolchain /usr/local/bin/bun /usr/local/bin/bun
# Copied alone and early so a Playwright bump is what invalidates this layer — exactly when the
# browser download must change too.
COPY agent-computer/package.json /tmp/agent-computer-package.json
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip xz-utils util-linux \
  && ln -s bun /usr/local/bin/bunx \
  && PLAYWRIGHT_VERSION="$(node -p "require('/tmp/agent-computer-package.json').dependencies.playwright.replace(/^[^0-9]*/, '')")" \
  && test -n "$PLAYWRIGHT_VERSION" \
  && bunx --bun "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium \
  && rm -rf /root/.cache /tmp/* /var/lib/apt/lists/* \
  # PINNED, BECAUSE THE CHART NAMES THESE NUMBERS. `computers.podSecurityContext` runs a computer
  # pod as 1001, and without `--uid` that is only where these happen to land today: `ubuntu:24.04`
  # ships its own `ubuntu` user at 1000, so the next two are 1001 and 1002. Let the base add one
  # more user ahead of these and every number shifts, the chart keeps asking for 1001, and a Bot's
  # computer starts as a uid that owns none of its files. Pinning makes it a contract.
  && useradd --uid 1001 --create-home --shell /bin/bash pwuser \
  && useradd --uid 1002 --create-home --shell /usr/sbin/nologin apiuser


FROM base AS deps

WORKDIR /src
# Keep completed downloads across retries and share them with the production install.
ENV BUN_INSTALL_CACHE_DIR=/var/cache/chisabot/bun

# Manifests first, so editing a source file does not reinstall the world.
COPY package.json bun.lock ./
# patchedDependencies（patches/*.patch）在 bun install 时应用，必须一起进上下文，否则 frozen-lockfile 安装失败。
COPY patches/ ./patches/
COPY tsconfig.base.json bunfig.toml ./
COPY app/package.json app/package.json
COPY server/package.json server/package.json
# HOISTED, NOT ISOLATED. `shared/` is not a workspace, yet both the app and the server import it, and
# its imports (`@json-render/core` and friends) are declared by the workspaces that use it. Under bun's
# isolated linker those packages exist only in each workspace's own `node_modules`, so resolving from
# `shared/` walks up to a root `node_modules` that does not have them and the build fails. The hoisted
# layout puts every package at the root, which is also the layout the running ChisaBot images have
# always had (deploy/Dockerfile.zh installs the same way).
RUN --mount=type=cache,target=/var/cache/chisabot/bun,sharing=locked \
    bun install --frozen-lockfile --omit=peer --linker hoisted

# The lockfile travels with the manifest, because `--frozen-lockfile` with no lockfile in the context
# is not an error: bun resolves afresh, succeeds, and the flag has decorated nothing. With both files
# here, the tree in the image is the tree this repository resolved and committed. Bun is already
# pinned twenty-odd lines above for the same reason; this is the install below it.
COPY agent-computer/package.json agent-computer/package.json
COPY agent-computer/bun.lock agent-computer/bun.lock
RUN --mount=type=cache,target=/var/cache/chisabot/bun,sharing=locked \
    cd agent-computer && bun install --frozen-lockfile

# A second tree with the build-time dependencies left out, for the runtime stage to take. Vite,
# biome, typescript and the test tooling are a gigabyte that nothing in a running container imports.
RUN --mount=type=cache,target=/var/cache/chisabot/bun,sharing=locked \
    mkdir -p /prod && cp package.json bun.lock /prod/ \
  && cp -r patches /prod/patches \
  && cd /prod && mkdir -p app server agent-computer \
  && cp /src/app/package.json app/package.json \
  && cp /src/server/package.json server/package.json \
  && bun install --frozen-lockfile --production --omit=peer --linker hoisted \
  && mkdir -p /prod/server/node_modules \
  && cp /src/agent-computer/package.json /src/agent-computer/bun.lock /prod/agent-computer/ \
  && cd /prod/agent-computer && bun install --frozen-lockfile --production


FROM deps AS app-build

COPY app app
COPY scripts scripts
COPY shared shared
# The server's source as well: the app's prebuild step reads the tenant package through
# `server/src/tenant-package`, so the app cannot be built without it.
COPY server server
COPY examples examples
COPY browser-extension browser-extension
# ChisaBot online update (docs/online-update.md): the web bundle carries the build id so open pages can
# tell a new server build apart ("有新版本，点此刷新"). Declared just before the RUN that reads them, so
# changing them never invalidates the dependency layers above.
ARG VITE_CHISABOT_BUILD_ID=dev
ARG VITE_MAGPIE_MANAGEMENT_URL=
# `app`'s own build script names `app/node_modules/vite`, which only exists under the isolated linker;
# with the hoisted tree above vite sits at the root. Same steps as the script (prebuild, then vite).
# Vite runs under node with a bounded heap rather than `bun --bun`: the host updater builds this inside
# a memory-capped builder (FULL_BUILD_MEMORY) next to other stages, and bun's heap has no such ceiling.
ARG VITE_MAX_OLD_SPACE=3072
RUN bun browser-extension/scripts/build.mjs \
  && bun scripts/generate-app-config.ts \
  && cd app && V=node_modules/vite/bin/vite.js && { [ -f "$V" ] || V="../$V"; } \
  && node --max-old-space-size="$VITE_MAX_OLD_SPACE" "$V" build


# The full install tree (dev dependencies included) as one tar, for the host updater only:
#   docker buildx build --target updater-deps --output type=local,dest=<dir> .
# A later code-only update builds the frontend against it instead of reinstalling. Never in an image.
FROM deps AS updater-deps-tar
RUN cd /src && find . -name node_modules -type d -prune | LC_ALL=C sort | tar -cf /node_modules.tar -T -

FROM scratch AS updater-deps
COPY --from=updater-deps-tar /node_modules.tar /node_modules.tar


FROM base AS runtime

# s6 rather than supervisord. The deciding difference is that s6 brings the container down when a
# supervised process exits, which is what makes the platform restart it. supervisord stays alive and
# the container keeps reporting healthy while the API inside it is dead.
ARG S6_OVERLAY_VERSION=3.2.1.0
ARG S6_OVERLAY_NOARCH_SHA256=42e038a9a00fc0fef70bf0bc42f625a9c14f8ecdfe77d4ad93281edf717e10c5
ARG S6_OVERLAY_X86_64_SHA256=8bcbc2cada58426f976b159dcc4e06cbb1454d5f39252b3bb0c778ccf71c9435
ARG S6_OVERLAY_AARCH64_SHA256=c8fd6b1f0380d399422fc986a1e6799f6a287e2cfa24813ad0b6a4fb4fa755cc
# `TARGETARCH` is filled in by the builder. s6 names its tarballs by uname, so amd64 and arm64 have
# to be translated. Hardcoding one of them builds fine on the other and then fails at start with an
# exec format error, which reads as a broken image rather than a wrong download.
ARG TARGETARCH
RUN case "${TARGETARCH}" in \
      amd64) S6_ARCH=x86_64; S6_ARCH_SHA256="${S6_OVERLAY_X86_64_SHA256}" ;; \
      arm64) S6_ARCH=aarch64; S6_ARCH_SHA256="${S6_OVERLAY_AARCH64_SHA256}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
  && curl -fsSL -o /tmp/s6-overlay-noarch.tar.xz \
    "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-noarch.tar.xz" \
  && curl -fsSL -o /tmp/s6-overlay-arch.tar.xz \
    "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-${S6_ARCH}.tar.xz" \
  && printf '%s  %s\n%s  %s\n' \
    "${S6_OVERLAY_NOARCH_SHA256}" /tmp/s6-overlay-noarch.tar.xz \
    "${S6_ARCH_SHA256}" /tmp/s6-overlay-arch.tar.xz \
    | sha256sum -c - \
  && tar -C / -Jxpf /tmp/s6-overlay-noarch.tar.xz \
  && tar -C / -Jxpf /tmp/s6-overlay-arch.tar.xz \
  && rm -f /tmp/s6-overlay-noarch.tar.xz /tmp/s6-overlay-arch.tar.xz

WORKDIR /app
# Pre-create the empty directory skeleton owned by apiuser so every subsequent COPY --chown
# writes directly as apiuser:apiuser without an overlayfs-doubling `chown -R /app` layer later.
RUN mkdir -p /app/server /app/examples /app/runtime/dsh /app/deploy/dsh /app/agent-computer /app/pc/src /app/scripts /app/app \
  && chown -R apiuser:apiuser /app

# Single apt layer installing embedded PostgreSQL 16 + pgvector, PostgreSQL 17/18 servers and
# clients for external-database backups and restore rehearsals, Python + Office libs for the Bot's
# shell (DESIGN.md §101.7), and sudo constrained strictly to `/usr/local/bin/chisabot-apt`.
# Placed BEFORE all application COPY steps so source changes never invalidate this ~350MB+ apt layer.
#
# PostgreSQL stays OFF unless `EMBEDDED_POSTGRES=on` is set (leave it off for managed DATABASE_URL).
# The embedded server remains 16; 17/18 are installed so pg_dump/pg_restore match a managed server
# and rehearse-restore.sh can restore a newer dump into a matching temporary server.
# `sudo` is restricted to `/usr/local/bin/chisabot-apt` (not `NOPASSWD: ALL`): `pwuser` can run
# `apt-get update` and install named packages, never `sudo cat /proc/1/environ` or arbitrary flags.
# Run with `--security-opt no-new-privileges` where supported; per-Bot computers + gVisor remain
# the isolation boundary for untrusted model code.
RUN --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    --mount=type=cache,target=/var/cache/apt/archives,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean \
  && printf 'Binary::apt::APT::Keep-Downloaded-Packages "true";\n' \
    > /etc/apt/apt.conf.d/keep-cache \
  # PINNED, BECAUSE EXISTING DATA VOLUMES CARRY THE OLD IMAGE'S NUMBERS. The prior image created
  # `postgres` through postgresql-common's `adduser --system`, which took the first free system ids:
  # uid 100, gid 102. The PGDG postgresql-common installed below uses `useradd --system` instead,
  # which allocates from the top of the range (997:997), so a container upgraded over an existing
  # `/var/lib/postgresql` volume (still owned by 100:102) could not read its cluster and PostgreSQL
  # exited with "could not access the server configuration file". Creating the user before apt
  # unpacks the package makes postinst keep it, pinning the contract deployed volumes depend on.
  && groupadd --gid 102 postgres \
  && useradd --uid 100 --gid 102 --system --no-create-home \
      --home-dir /var/lib/postgresql --shell /usr/sbin/nologin postgres \
  && install -d /usr/share/postgresql-common/pgdg /etc/postgresql-common \
  && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
  && . /etc/os-release \
  && printf 'deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt %s-pgdg main\n' "${VERSION_CODENAME}" \
    > /etc/apt/sources.list.d/pgdg.list \
  && printf 'create_main_cluster = false\n' > /etc/postgresql-common/createcluster.conf \
  && apt-get -o Acquire::Retries=4 update \
  && apt-get -o Acquire::Retries=4 -o Dpkg::Options::="--force-confold" install -y --no-install-recommends \
      postgresql-16 postgresql-16-pgvector \
      postgresql-17 postgresql-17-pgvector \
      postgresql-18 postgresql-18-pgvector \
      python3 python3-pip python3-venv python-is-python3 python3-openpyxl python3-docx \
      sudo \
  && rm -rf /var/lib/postgresql/17 /var/lib/postgresql/18 /etc/postgresql/17 /etc/postgresql/18 \
  && test "$(id -u postgres)" = 100 \
  && test "$(id -g postgres)" = 102 \
  && mkdir -p /var/lib/postgresql/data /var/run/postgresql \
  && chown -R 100:102 /var/lib/postgresql /var/run/postgresql \
  && python -c 'import openpyxl, docx' \
  && printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    'export DEBIAN_FRONTEND=noninteractive' \
    'cmd="${1:-}"' \
    'if [ "$cmd" = "update" ]; then' \
    '  shift' \
    '  [ "$#" -eq 0 ] || { echo "chisabot-apt: update takes no arguments" >&2; exit 2; }' \
    '  exec /usr/bin/apt-get update' \
    'elif [ "$cmd" = "install" ]; then' \
    '  shift' \
    '  [ "$#" -ge 1 ] || { echo "chisabot-apt: install requires at least one package name" >&2; exit 2; }' \
    '  for pkg in "$@"; do' \
    '    case "$pkg" in' \
    '      -*|*/*|*.deb) echo "chisabot-apt: invalid package argument: $pkg" >&2; exit 2 ;;' \
    '    esac' \
    '    printf "%s\n" "$pkg" | grep -Eq "^[a-zA-Z0-9][a-zA-Z0-9.+:-]*$" || { echo "chisabot-apt: invalid package name: $pkg" >&2; exit 2; }' \
    '  done' \
    '  exec /usr/bin/apt-get install -y --no-install-recommends -- "$@"' \
    'else' \
    '  echo "Usage: sudo /usr/local/bin/chisabot-apt {update|install <pkg>...}" >&2' \
    '  exit 2' \
    'fi' \
    > /usr/local/bin/chisabot-apt \
  && chown root:root /usr/local/bin/chisabot-apt \
  && chmod 0755 /usr/local/bin/chisabot-apt \
  && sh -n /usr/local/bin/chisabot-apt \
  && printf '%s\n' \
    'pwuser ALL=(root) NOPASSWD: /usr/local/bin/chisabot-apt' \
    > /etc/sudoers.d/pwuser \
  && chmod 0440 /etc/sudoers.d/pwuser \
  && visudo -cf /etc/sudoers.d/pwuser

# THE PACKAGE MANAGER AND THE SHELL STAY. Both were removed here once as hardening, which was
# backwards: a Bot being able to open a shell and install what a task needs is a requested feature,
# not an oversight. Removing them hardens the image by deleting the product.
#
# What makes that safe is not their absence. It is that a Bot reaches them the same way it reaches
# anything else, through the gateway: resolve, decide against the policy, write the audit row, then
# act. A command is a decision like a click is.

# NOTHING THAT MATTERS RUNS AS ROOT.
#
# s6 stays root because that is the only way it can drop each service to a different user, and they
# genuinely differ: the browser and the Bot's shell run as `pwuser`, the API and migrations as
# `apiuser`, the database as `postgres`. One shared account would put the process that renders the
# open internet in the same skin as the one holding the audit trail.
#
# This matters more than usual here. Chromium is launched with `--no-sandbox` unless the host can
# support its sandbox, and with that flag the process user IS the boundary, so root would mean a
# page exploit lands as root.
#
# The two directories the browser writes are its workspace and its profile, the second being what
# keeps a Bot signed in between turns. Owned here, because a non-root process cannot create them at
# the root of the filesystem and the failure surfaces as EACCES on the first navigation.
#
# `npm install -g` MUST NOT NEED ROOT.
#
# The Bot's shell runs as `pwuser` (agent-computer/src/shell.ts), but npm's built-in prefix is
# /usr/local, which is root-owned. Every `npm i -g` a Bot ran therefore died with EACCES a second or
# two in, and a model reading that result narrated it as "the call was interrupted" rather than as a
# permission error: a Bot that cannot install a tool describes the task instead of doing it, which is
# the whole reason the shell exists.
#
# The prefix moves to the workspace volume — the Bot's own writable home (HOME is /workspace for a
# command, see shell.ts) — so an installed tool survives a restart with the Bot's files. Its bin is
# APPENDED to PATH, not prepended: a package the Bot installs must not shadow the `node` and `bun`
# this image runs on.
RUN mkdir -p /usr/local/etc /workspace /profiles /var/lib/chisabot-dsh \
  && npm config set prefix /workspace/.npm-global --global \
  && chown -R pwuser:pwuser /workspace /profiles \
  && chown apiuser:apiuser /var/lib/chisabot-dsh
ENV PATH="${PATH}:/workspace/.npm-global/bin"
ENV CHISABOT_DSH_ROOT=/var/lib/chisabot-dsh

# BOTH HALVES OF THE TREE COME FROM /prod. A workspace install is two directories, not one: the
# packages it could hoist go to the root `node_modules`, and a per-workspace `node_modules` sits
# beside each manifest holding the rest. The server's half used to be taken from /src, which is the
# unpruned install, so the prune above bought nothing where the server actually resolves — and
# a development dependency shipped as a symlink into a store the prune had
# emptied, along with the two `.bin` shims pointing at it. Every dependency `server/package.json`
# declares resolves from the /prod half; the ones it does not declare are absent now rather than
# present and broken.
COPY --chown=apiuser:apiuser --from=deps /prod/node_modules node_modules
COPY --chown=apiuser:apiuser --from=deps /prod/server/node_modules server/node_modules
COPY --chown=apiuser:apiuser --from=deps /src/package.json package.json
COPY --chown=apiuser:apiuser --from=deps /src/bun.lock bun.lock
COPY --chown=apiuser:apiuser --from=deps /prod/agent-computer/node_modules agent-computer/node_modules
COPY --chown=apiuser:apiuser --from=dsh-deps /runtime/dsh/node_modules runtime/dsh/node_modules

# Only runtime server directories (src/drizzle/scripts/package.json); never ship server/tests into the image.
COPY --chown=apiuser:apiuser server/package.json server/package.json
COPY --chown=apiuser:apiuser server/src server/src
COPY --chown=apiuser:apiuser server/drizzle server/drizzle
COPY --chown=apiuser:apiuser server/scripts server/scripts
COPY --chown=apiuser:apiuser shared shared
COPY --chown=apiuser:apiuser examples/zh-CN examples/zh-CN
COPY --chown=apiuser:apiuser runtime/dsh/package.json runtime/dsh/package-lock.json runtime/dsh/
COPY --chown=apiuser:apiuser runtime/dsh/src runtime/dsh/src
COPY --chown=apiuser:apiuser deploy/dsh deploy/dsh
RUN node deploy/dsh/compatibility.mjs --print > deploy/dsh/runtime-compat.json \
  && chown apiuser:apiuser deploy/dsh/runtime-compat.json \
  && bun -e 'await import("@ag-ui/client"); await import("./runtime/dsh/src/client.mjs")'
COPY --chown=apiuser:apiuser agent-computer/src agent-computer/src
COPY --chown=apiuser:apiuser pc/src/agent-runtime pc/src/agent-runtime
COPY --chown=apiuser:apiuser agent-computer/package.json agent-computer/package.json

# `bun run composio:smoke`, because the manifest copied above carries that entry and the question it
# answers belongs here rather than on a laptop: it asks what THIS deployment's Composio key can see,
# and that key is the one in this container's environment. It reads `server/src/plugins/composio*`,
# which is already in the image, so the file itself was the only thing missing and the entry was an
# instruction that could not be followed where it shipped.
#
# ONE FILE, NOT `scripts/`. The others there are the laptop's. `diagram` and `mock:knowledge` reach
# for development fixtures and `roughjs`, which the prune above removes; `test:ci` runs a suite that
# is not in the image; `generate:app-config` writes a file the build has already baked into
# `app/dist`. Copying the directory ships four more entries with nothing to do here, to fix one that
# has something to do.
COPY --chown=apiuser:apiuser scripts/composio-smoke.ts scripts/composio-smoke.ts

# The built app, served by the API on the same origin. There is no CORS in this server, so this is
# not a convenience: two origins would simply fail.
COPY --chown=apiuser:apiuser --from=app-build /src/app/dist app/dist
COPY --chown=apiuser:apiuser --from=app-build /src/browser-extension/dist browser-extension/dist
ENV APP_DIST_DIR=/app/app/dist

COPY docker/s6 /etc/s6-overlay

# Where a Bot's files live. Mount a volume here to keep them across a redeploy; without one they are
# as durable as the container, which for a trial is the honest default.
ENV WORKSPACE_DIR=/workspace
ENV PROFILES_DIR=/profiles

# The browser is on loopback inside this container and reachable from nowhere else.
#
# No private-host allowance is set for it, and none is needed. Reaching the sibling process goes
# through `checkComputerAddress`, which decides on the protocol and the metadata floor and never
# consults `AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS`. That switch governs where a *Bot* may browse and
# which endpoint one may be registered against, so setting it here bought nothing for this address
# and let a Bot reach whatever this container's network reaches, which on a default bridge is the
# host's LAN.
ENV AGENT_COMPUTER_URL=http://127.0.0.1:4100

# postgres-init supplies the URL in embedded mode. External deployments provide their own.
ENV EMBEDDED_POSTGRES=off

ENV NODE_ENV=production
ENV PORT=3001
EXPOSE 3001

# One port out. The browser's 4100 is deliberately not exposed: it holds real logins and its only
# caller is the process next to it.
# /health is readiness (2s database ping); /health/live is liveness only.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 \
  CMD curl -fsS --max-time 4 http://127.0.0.1:3001/health >/dev/null

ENTRYPOINT ["/init"]


# ChisaBot: the image `docker build .` produces and the host updater's full update builds
# (deploy/updater/update.sh, docs/online-update.md). Last stage, so it is the default target.
FROM runtime AS chisabot

# Migrations wait for the embedded database instead of racing it on a cold start.
COPY deploy/migrate-wait.sh /etc/s6-overlay/scripts/migrate-wait.sh
RUN chmod 755 /etc/s6-overlay/scripts/migrate-wait.sh \
  && sh -n /etc/s6-overlay/scripts/migrate-wait.sh \
  && test -x /usr/bin/pg_isready \
  && test -x /etc/s6-overlay/scripts/migrate.sh \
  && printf '%s\n' '/command/with-contenv /etc/s6-overlay/scripts/migrate-wait.sh' \
    > /etc/s6-overlay/s6-rc.d/migrate/up
ENV TENANT_PACKAGE_DIR=../examples/zh-CN
ENV CHISABOT_PANEL_COMMANDS=1

# What GET /api/version reports (server/src/build-info.ts). Last, so a new build id costs one tiny layer.
ARG CHISABOT_VERSION=0.0.0
ARG CHISABOT_COMMIT=
ARG CHISABOT_BUILD=dev
ARG CHISABOT_BUILT_AT=
ARG CHISABOT_IMAGE=
RUN printf '{"version":"%s","commit":"%s","buildId":"%s","builtAt":"%s","image":"%s"}\n' \
    "$CHISABOT_VERSION" "$CHISABOT_COMMIT" "$CHISABOT_BUILD" "$CHISABOT_BUILT_AT" "$CHISABOT_IMAGE" > /app/build-info.json \
  && chown apiuser:apiuser /app/build-info.json
LABEL org.opencontainers.image.title="ChisaBot" \
      org.opencontainers.image.revision="${CHISABOT_COMMIT}" \
      org.opencontainers.image.version="${CHISABOT_VERSION}" \
      chisabot.locale="zh-CN" \
      chisabot.commit="${CHISABOT_COMMIT}" \
      chisabot.build="${CHISABOT_BUILD}" \
      chisabot.full-build="1"
