#!/usr/bin/env bash
set -euo pipefail
stage=$(mktemp -d /tmp/tangram-brief-update.XXXXXX)
archive=$(mktemp -d /opt/tangram/brief-backup.XXXXXX)
chmod 700 "$archive"
tar -xzf /tmp/tangram-brief-update.tar.gz -C "$stage"
systemctl stop tangram
trap 'systemctl start tangram' EXIT
cp -a /var/lib/tangram "$archive/data"
tar -czf "$archive/code.tar.gz" -C /opt/tangram/app server scripts dist
cp -a "$stage/server/." /opt/tangram/app/server/
cp -a "$stage/scripts/." /opt/tangram/app/scripts/
cp -a "$stage/dist/." /opt/tangram/app/dist/
(cd "$stage" && /opt/tangram/runtime/bin/node /opt/tangram/app/scripts/processing-check.mjs)
(cd "$stage" && /opt/tangram/runtime/bin/node /opt/tangram/app/scripts/backup-check.mjs)
snapshot=/var/lib/tangram/local-import-20261127
if [[ ! -e "$snapshot" ]]; then
  install -d -o tangram -g tangram -m 700 "$snapshot"
  tar -xzf /tmp/tangram-local-snapshot.tar.gz -C "$snapshot"
  chown -R tangram:tangram "$snapshot"
fi
cd /opt/tangram/app
runuser -u tangram -- env TANGRAM_ROOT=/var/lib/tangram /opt/tangram/runtime/bin/node scripts/import-snapshot.mjs "$snapshot"
runuser -u tangram -- env TANGRAM_ROOT=/var/lib/tangram /opt/tangram/runtime/bin/node scripts/import-snapshot.mjs "$snapshot" --commit
install -d -o tangram -g tangram -m 700 /var/lib/tangram/backups
install -m 644 "$stage/deploy/tangram-backup.service" /etc/systemd/system/tangram-backup.service
install -m 644 "$stage/deploy/tangram-backup.timer" /etc/systemd/system/tangram-backup.timer
systemctl daemon-reload
runuser -u tangram -- env TANGRAM_ROOT=/var/lib/tangram /opt/tangram/runtime/bin/node scripts/backup.mjs create
systemctl enable --now tangram-backup.timer
systemctl start tangram
systemctl is-active tangram
curl --fail --silent http://127.0.0.1:5177/api/health
