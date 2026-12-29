#!/bin/bash
# «Волпень»: забрать ночные бэкапы с VPS (137.22.150.127:/root/backups/volpen) сюда.
# Ключ ~/.ssh/volpen_backup — только чтение этой папки (rrsync -ro), хост volpen-backup в ~/.ssh/config.
# Здесь храним 60 дней (на сервере — 14). В бэкапах есть пароли (volpen.env_*) — папка только для владельца.
# Лог: ~/backups/volpen/pull.log. Запускает volpen-pull-loop.sh раз в сутки.
set -uo pipefail
umask 077
DST="$HOME/backups/volpen"
KEEP_DAYS=60
LOG="$DST/pull.log"
mkdir -p "$DST"
log() { echo "$(date '+%F %T') $*" >> "$LOG"; }

if ! out=$(rsync -a --timeout=120 --include='db_*.sql.gz' --include='n8n_*.tar.gz' --include='volpen.env_*' \
      --exclude='*' volpen-backup: "$DST/" 2>&1); then
  log "ОШИБКА rsync: $(echo "$out" | tr '\n' ' ' | cut -c1-300)"
  exit 1
fi

# Целы ли архивы за последние 2 дня
bad=0
for f in $(find "$DST" -maxdepth 1 -type f \( -name 'db_*.sql.gz' -o -name 'n8n_*.tar.gz' \) -mtime -2); do
  case "$f" in
    *.sql.gz) gzip -t "$f" 2>/dev/null && zcat "$f" | tail -1 | grep -q 'Dump completed' || { log "БИТЫЙ $f"; bad=1; } ;;
    *.tar.gz) tar -tzf "$f" >/dev/null 2>&1 || { log "БИТЫЙ $f"; bad=1; } ;;
  esac
done

# Свежесть: новый дамп базы должен быть не старше 26 часов
newest=$(ls -1t "$DST"/db_*.sql.gz 2>/dev/null | head -1)
if [ -z "$newest" ] || [ $(( $(date +%s) - $(stat -c %Y "$newest") )) -gt $((26*3600)) ]; then
  log "УСТАРЕЛ: самый новый дамп базы ${newest:-нет} — бэкап на сервере не сработал?"
  bad=1
fi

find "$DST" -maxdepth 1 -type f \( -name 'db_*' -o -name 'n8n_*' -o -name 'volpen.env_*' \) -mtime +$KEEP_DAYS -delete
n=$(ls -1 "$DST"/db_*.sql.gz 2>/dev/null | wc -l)
[ $bad -eq 0 ] && log "ok: дампов базы $n, последний $(basename "$newest"), папка $(du -sh "$DST" | cut -f1)"
exit $bad
