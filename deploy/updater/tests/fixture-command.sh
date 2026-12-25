#!/bin/bash
# Test doubles installed under private PATH by update-cutover.sh only.
set -euo pipefail
U=${CHISABOT_UPDATER_HOME:?}
[[ $U = */chisabot-update-test.????????/"${SCENARIO:?}" ]] || exit 99
ZIP=chisabot-chrome-extension.zip
case "${0##*/}" in
  git)
    shift
    while [ $# -gt 0 ]; do
      case "$1" in
        -c) shift 2 ;;
        *) break ;;
      esac
    done
    case "$1" in
      cat-file) exit 0 ;;
      rev-parse) echo "$REVISION" ;;
      verify-commit) [ "$SCENARIO" != unsigned ] ;;
      archive) tar -cf - -C "$U/source" . ;;
      *) exit 91 ;;
    esac ;;
  flock)
    case "$SCENARIO:$*" in 'locked:-n 9'|'deploy-lock:-w 60 8'|'manual-lock:-w 60 8') exit 1 ;; esac ;;
  curl)
    if [[ "${SCENARIO:-}" = gate-* ]]; then
      out=""
      url=""
      while [ $# -gt 0 ]; do
        case "$1" in
          -o) out="$2"; shift 2 ;;
          -H|--max-time|-w) shift 2 ;;
          -s|-sS|-fsS|-fs|-f) shift ;;
          *) url="$1"; shift ;;
        esac
      done
      case "$url" in
        */api/admin/health) body='{"ok":true}'; code=200 ;;
        */api/version) body='{"version":"1.2.3","buildId":"new"}'; code=200 ;;
        */health) body='{"status":"ok"}'; code=200 ;;
        *) body=''; code=200 ;;
      esac
      [ -z "$out" ] || printf '%s' "$body" > "$out"
      printf '%s' "$code"
      exit 0
    fi
    exit 0 ;;
  chown)
    echo held > "$U/held"
    if [ "$SCENARIO" = replaced ]; then echo other-job > "$U/dsh/.maintenance"; exit 1; fi
    [ "$SCENARIO" != chown ] ;;
  chmod)
    if [ "$SCENARIO" = chmod ] && [ "$1" = 755 ]; then exit 1; fi
    exec /bin/chmod "$@" ;;
  mv)
    if [ "$SCENARIO" = publish ] && [[ "${!#}" = */rollback-to-old.sh ]]; then exit 1; fi
    exec /bin/mv "$@" ;;
  node)
    case "$1" in
      *vite.js) mkdir -p dist/assets; echo '<main/>' > dist/index.html; echo new > dist/assets/build.js ;;
      */reader-compatibility.mjs)
        if [ "$2" = --record ]; then
          if [[ $SCENARIO = reader || $SCENARIO = manual-reader || ${FAIL_READER:-} = yes ]] && [ "$4" = candidate ]; then exit 1; fi
          echo "$4" > "$3"
        fi ;;
      */backup-state.mjs) exit 0 ;;
      *) exit 92 ;;
    esac ;;
  bun)
    case "$1" in
      browser-extension/scripts/build.mjs)
        mkdir -p browser-extension/dist
        cp "$CANDIDATE/$ZIP" browser-extension/dist/
        if [ "$SCENARIO" != missing ]; then cp "$CANDIDATE/manifest.json" browser-extension/dist/; fi ;;
      scripts/generate-app-config.ts) exit 0 ;;
      *) exit 93 ;;
    esac ;;
  docker)
    case "$1" in
      image) if [[ $* = *RootFS.Layers* ]]; then echo 18; fi ;;
      logs|images) exit 0 ;;
      inspect)
        if [ "$2" != "-f" ]; then
          [ "$2" = fixture ] || exit 1
          echo '[]'
          exit 0
        fi
        case "$3" in
          *Mounts*) echo "$U/volume" ;;
          *Config.Image*) cat "$U/running" ;;
          *Health.Status*) if [ "$SCENARIO" = gate-hold ]; then echo unhealthy; else echo healthy; fi ;;
          *State.Running*) echo true ;;
          *RestartCount*) if [ "$SCENARIO" = gate-hold ]; then echo 1; else echo 0; fi ;;
          *) exit 94 ;;
        esac ;;
      exec)
        case "$*" in
          *'test -f /app/deploy/dsh/ops.ts'*) exit 0 ;;
          *chisabot-pg-compat*)
            case "$*" in
              *'--check'*) echo 'PostgreSQL server major 17 is supported by the bundled pg_dump clients (16/17/18).' ;;
              *) echo dump ;;
            esac ;;
          *'pg_dump '*) echo dump ;;
          *'select count('*|*'ops.ts busy'|*'ops.ts bindings') echo 0 ;;
          *'ops.ts enabled') echo 1 ;;
          *'ops.ts compatibility') echo current ;;
          *'ops.ts health'|*'ops.ts snapshot') echo '{}' ;;
          *'cat /run/s6/container_environment/CHISABOT_DSH_ROOT'*) echo /mock ;;
          *'/command/with-contenv /bin/sh -c '*) shift 5; exec "$@" ;;
          *) exit 95 ;;
        esac ;;
      run)
        if [[ "$*" = *runtime-compat.json* ]]; then echo candidate; exit 0; fi
        # Run the actual build entry point with the image's /src and /tmp remapped.
        export BUILD_SRC="$U/build/src"
        payload=${!#}
        payload=${payload//\/src/\"\$BUILD_SRC\"}
        payload=${payload//\/tmp\/vite.log/\"\$BUILD_SRC\/vite.log\"}
        cd "$BUILD_SRC"
        exec sh -c "$payload" ;;
      build)
        context=${!#}
        # Model only the extension layer in the generated Docker context.
        dist=browser-extension/dist
        while read -r -a args; do
          case "${args[0]:-}" in
            RUN)
              if [ "${args[1]}" = rm ] && [ "${args[2]}" = -rf ]; then
                for path in "${args[@]:3}"; do
                  if [ "$path" = "/app/$dist" ]; then rm "$U/image/$dist/old-only.js"; fi
                done
              fi ;;
            COPY)
              if [ "${args[${#args[@]}-1]}" = "/app/$dist" ] && [ "${args[${#args[@]}-2]}" = "$dist" ]; then
                cp -a "$context/$dist/." "$U/image/$dist/"
              fi ;;
          esac
        done < "$context/Dockerfile" ;;
      compose)
        case "$*" in
          *'config --format json') exit 1 ;;
          *'config --quiet')
            [ "$SCENARIO" != config ] || exit 1
            if [ "$SCENARIO" = interrupt ]; then [ "$PPID" = "${UPDATER_PID:?}" ] && kill -TERM "$PPID"; fi ;;
          *' up -d '*)
            grep -q '"job":"job1"' "$U/dsh/.maintenance" || [ "$(cat "$U/dsh/.maintenance")" = job1 ] || exit 98
            touch "$U/swapped"
            if [[ $* = *'--wait-timeout 240 '* ]]; then
              echo local/fake:new > "$U/running"
              if [ "$SCENARIO" = up ]; then exit 1; fi
            else
              case "$SCENARIO" in
                rollback|manual-up) exit 1 ;;
                manual-ok) echo local/fake:previous > "$U/running" ;;
                *) echo local/fake:old > "$U/running" ;;
              esac
            fi ;;
          *) exit 96 ;;
        esac ;;
      *) exit 97 ;;
    esac ;;
  *) exit 98 ;;
esac
