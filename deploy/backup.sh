#!/usr/bin/env bash
# Ежедневная копия базы рекордов (запускается из /etc/cron.d/uptime-backup).
# Восстановить: systemctl stop uptime-api; cp <копия> /var/lib/uptime/uptime.db; systemctl start uptime-api
set -euo pipefail
DB=/var/lib/uptime/uptime.db
DIR=/var/backups/uptime
mkdir -p "$DIR"
[ -f "$DB" ] || exit 0
# .backup делает целостную копию даже во время работы сервера.
sqlite3 "$DB" ".backup '$DIR/uptime-$(date +%F).db'"
find "$DIR" -name 'uptime-*.db' -mtime +14 -delete
