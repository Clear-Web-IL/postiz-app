#!/usr/bin/env bash
# Run as deploy from the VPS. Pass the GHCR digest from the Actions job summary.
set -Eeuo pipefail
umask 077
cd "$HOME/postiz"
image=${1:-}
[[ $image =~ ^ghcr.io/clear-web-il/postiz-app@sha256:[0-9a-f]{64}$ ]] || { echo 'Pass the full GHCR image@sha256 digest'; exit 1; }
sudo -v
d() { sudo docker "$@"; }
file=docker-compose.yaml
[[ -f $file && ! -L $file ]]
exec 9>.clearweb-deploy.lock
flock -n 9
[[ $(d compose ps -q postiz) == "$(d inspect -f '{{.Id}}' postiz)" ]]
old=$(d inspect -f '{{.Image}}' postiz)
[[ $old == sha256:cf0d1bb5be39dc5bbebbae9ba054045df4d78ac74504d7fd49812c144859d230 ]] || { echo 'Unexpected source image. Review before migrating.'; exit 1; }
version=$(d exec postiz printenv NEXT_PUBLIC_VERSION || true)
[[ $version == v2.26.4 || $version == 2.26.4 ]] || { echo "Verify source release first (found $version)"; exit 1; }
d pull "$image"
backup=$(mktemp -d "$HOME/postiz-backup-XXXXXXXX")
echo "Backup directory $backup"
cp "$file" "$backup/original.yaml"
cp -r patches "$backup/"
if [[ -f .env ]]; then cp .env "$backup/"; fi
tag=postiz-local:rollback-$(date +%s)
d tag "$old" "$tag"
python3 - "$image" "$tag" "$backup" <<'PY'
from pathlib import Path
import sys,re
image,tag,backup=sys.argv[1:]
s=Path('docker-compose.yaml').read_text()
pattern=r"""(?m)^(\s*image:\s*)['"]?ghcr.io/gitroomhq/postiz-app:latest['"]?[ \t]*(?=#|$)"""
def replace(t):
    out,n=re.subn(pattern,lambda m:m[1]+t+' ',s)
    if n!=1: raise SystemExit('Unexpected Compose image')
    return out
b=Path(backup)
(b/'rollback.yaml').write_text(replace(tag))
new,n=re.subn(r"""(?m)^[ \t]*-\s*['"]?\./patches/linkedin-(?:page-)?(backend|orchestrator)\.js:/app/apps/\1/dist/libraries/nestjs-libraries/src/integrations/social/linkedin(?:\.page)?\.provider\.js:ro['"]?[ \t]*\n""",'',replace(image))
if n!=4: raise SystemExit('Expected the four existing read-only LinkedIn patches')
(b/'new.yaml').write_text(new)
PY
d compose --project-directory "$PWD" -f "$backup/new.yaml" config --format json | python3 -c '
import json,sys
s=json.load(sys.stdin)["services"]["postiz"]
assert s["image"]==sys.argv[1]
assert all(s["environment"].get("LINKEDIN_"+prefix+"CLIENT_"+key) for prefix in ("","PAGE_") for key in ("ID","SECRET"))
assert all(v["type"]=="volume" for v in s["volumes"])
assert {v["target"].rstrip("/") for v in s["volumes"]}=={"/config","/uploads"}
' "$image"
for db in postiz-postgres temporal-postgresql; do
  d compose exec -T "$db" sh -ec 'pg_dumpall -U "$POSTGRES_USER"' | gzip > "$backup/$db.sql.gz"
  gzip -t "$backup/$db.sql.gz"
done
d exec postiz tar czf - -C / config uploads > "$backup/files.tar.gz"
tar tzf "$backup/files.tar.gz" >/dev/null
cmp "$file" "$backup/original.yaml"
echo "Manual rollback: cd ~/postiz && cp $backup/rollback.yaml $file && sudo docker compose up -d --no-deps --pull never postiz"
rollback() {
  trap - ERR INT TERM HUP
  echo 'Rolling back Postiz'
  cp "$backup/rollback.yaml" "$file"
  d compose up -d --no-deps --pull never postiz
  exit 1
}
trap rollback ERR INT TERM HUP
install -m 600 "$backup/new.yaml" "$file"
d compose config --quiet
d compose up -d --no-deps --pull never postiz
for i in {1..60}; do
  if [[ $(curl -s -m 6 -o /dev/null -w '%{http_code}' http://127.0.0.1:4007/api/user/self) == 401 ]] &&
     curl -fsSL -m 10 https://postiz.clearweb.co.il/auth -o /dev/null &&
     [[ $(d inspect -f '{{.Image}}' postiz) == "$(d image inspect -f '{{.Id}}' "$image")" ]] &&
     d exec postiz pm2 jlist | python3 -c 'import sys,json;assert {"backend","frontend","orchestrator"} <= {x["name"] for x in json.load(sys.stdin) if x["pm2_env"]["status"]=="online"}'; then
    trap - ERR INT TERM HUP
    echo 'Postiz responded. Check Sunday calendar and both LinkedIn channels.'
    exit 0
  fi
  sleep 5
done
rollback
