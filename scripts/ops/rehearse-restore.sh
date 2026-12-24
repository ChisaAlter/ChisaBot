#!/bin/bash
# Run on a Docker host with the ChisaBot image already present. The only
# bind mount is a completed backup. No production volumes, ports or env.
set -euo pipefail
batch=${1:?Supply the absolute directory of a completed full backup}
[[ "$batch" = /* && -d "$batch" && ! -L "$batch" && "$batch" != *','* ]] || exit 64
[[ -s "$batch/backup-manifest.json" && ! -L "$batch/backup-manifest.json" ]] || exit 64
image=$(docker inspect -f '{{.Image}}' "${2:-${CHISABOT_APP_CONTAINER:-chisabot-zh}}")
root=$(docker info --format '{{.DockerRootDir}}')
(( $(df -PB1 "$root" | awk 'END {print $4}') > 32*1024*1024*1024 )) || exit 73
name="chisabot-rehearsal-$(date +%s)-$$"
id=$(docker create --network none --name "$name" --memory 4g --cpus 2 \
  --security-opt=no-new-privileges --mount "type=bind,src=$batch,dst=/backup,readonly" \
  -i --entrypoint /bin/bash "$image" -s)
trap 'docker rm -fv "$id" >/dev/null' EXIT
trap 'exit 130' INT TERM
docker start -ai "$id" <<'INSIDE'
set -euo pipefail
umask 077
export PGHOST=/tmp/rehearsal PGUSER=postgres PGDATABASE=postgres
install -d -m 700 -o postgres -g postgres "$PGHOST"
pg() { runuser -u postgres -- "$@"; }
nice -n 10 python3 - <<'PY'
import json, pathlib, sqlite3, tarfile, tempfile, sys
sys.excepthook = lambda t,v,b: print('Archive verification failed',t.__name__,file=sys.stderr)
base = pathlib.Path("/backup")
m = json.loads((base/"backup-manifest.json").read_bytes())
assert m["owner"] == "chisabot-updater" and m["kind"] == "full" and m["state"] == "complete"
files = {}
for a in m["artifacts"]:
    p = base/a["name"]
    assert p.resolve().is_relative_to(base) and p.is_file() and not p.is_symlink()
    assert p.stat().st_size == a["bytes"] > 0
    files[p.relative_to(base).as_posix()] = p
assert {"auth-data.tgz","workspace-volume.tgz","profiles-volume.tgz","build-info.json","runtime-compat.json"} <= files.keys()
assert any(s.startswith("cutover/") and s.endswith("/chisabot.dump") for s in files)
print("inventory",m["completedAt"],len(files),flush=True)
groups={}
for path,p in files.items():
    if p.suffix != ".tgz": continue
    group = path.split("/")[0].split("-")[0]
    count = size = links = 0
    with tempfile.TemporaryDirectory() as tmp, tarfile.open(p,"r|gz") as archive:
        for entry in archive:
            if not entry.isfile():
                links += int(entry.issym() or entry.islnk())
                continue
            # Replay data files only. Do not restore ownership, nodes or links.
            if group == "config":
                with archive.extractfile(entry) as stream:
                    while stream.read(1024*1024): pass
            else:
                archive.extract(entry,path=tmp,set_attrs=False,filter="data")
                assert (pathlib.Path(tmp)/entry.name).stat().st_size == entry.size
            count += 1
            size += entry.size
        if group == "auth":
            with sqlite3.connect("file:"+tmp+"/sessions.sqlite?mode=ro",uri=True) as db:
                assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            print("auth sqlite integrity ok",flush=True)
    groups[group] = groups.get(group,0) + count
    print(group,"regular files",count,"bytes",size,"links skipped",links,flush=True)
assert {"auth","workspace","profiles","config","cutover"} <= groups.keys()
PY
dump=/backup/cutover/accounts/chisabot.dump
if [[ ! -s "$dump" ]]; then dump=/backup/cutover/chisabot.dump; fi
root=${CHISABOT_PG_CLIENT_ROOT:-/usr/lib/postgresql}
newest_restore=""
for v in 18 17 16; do
  if [[ -x "$root/$v/bin/pg_restore" ]]; then newest_restore="$root/$v/bin/pg_restore"; break; fi
done
[[ -n "$newest_restore" ]] || { echo "No pg_restore client found under $root" >&2; exit 1; }
header=$("$newest_restore" -l "$dump" 2>/dev/null || true)
source_major=$(sed -n 's/.*Dumped from database version: *\([0-9][0-9]*\).*/\1/p' <<<"$header" | head -n 1)
if [[ -z "$source_major" ]]; then
  source_major=$(sed -n 's/.*Dumped by pg_dump version: *\([0-9][0-9]*\).*/\1/p' <<<"$header" | head -n 1)
fi
[[ -n "$source_major" ]] || { echo "Cannot determine the PostgreSQL version of the backup dump (supported: 16, 17, 18)" >&2; exit 1; }
restore_major=$source_major
[[ "$restore_major" -lt 16 ]] && restore_major=16
if [[ ! -x "$root/$restore_major/bin/initdb" || ! -x "$root/$restore_major/bin/pg_restore" ]]; then
  echo "Backup dump is from PostgreSQL $source_major, but this image has no PostgreSQL $restore_major server/client (supported: 16, 17, 18)." >&2
  exit 1
fi
export PATH="$root/$restore_major/bin:$PATH"
echo "rehearsal server PostgreSQL $restore_major (dump from PostgreSQL $source_major)"
pg initdb -D "$PGHOST/db" --auth-local=trust --auth-host=reject -E UTF8 --locale=C >/dev/null
pg pg_ctl -D "$PGHOST/db" -o "-k $PGHOST -c listen_addresses='' -c max_connections=12" -l "$PGHOST/log" -w start >/dev/null
trap 'pg pg_ctl -D "$PGHOST/db" -m fast -w stop >/dev/null' EXIT
# Restore errors can contain SQL rows. Only expose a class of failure.
if ! pg pg_restore --no-owner --no-privileges --exit-on-error -d postgres < "$dump" 2>"$PGHOST/restore.log"; then
  echo "Database restore failed" >&2
  exit 1
fi
pg psql -X -qAt -v ON_ERROR_STOP=1 <<'SQL'
select 'postgres='||current_setting('server_version');
select 'migrations='||count(*) from drizzle.__drizzle_migrations;
select 'user_tables='||count(*) from pg_stat_user_tables;
select 'threads='||count(*)||', messages='||coalesce(sum(jsonb_array_length(messages)),0) from chisabot_local_threads;
select 'channels='||count(*) from channels;
select 'commands='||count(*) from chisabot_conversation_commands;
do $$ begin
  if exists(select from pg_index where not indisvalid) or
     exists(select from chisabot_local_threads where jsonb_typeof(messages) <> 'array')
  then raise exception 'Restored schema or history check failed'; end if;
end $$;
SQL
echo 'Isolated restore verified'
INSIDE
