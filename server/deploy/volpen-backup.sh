#!/bin/bash
# «Волпень» — ночной бэкап: база MySQL (с процедурами, триггерами, событиями) + данные n8n.
# Хранится 14 дней в /root/backups/volpen. Запуск: cron 03:30 MSK, лог — /root/backups/volpen/backup.log
set -euo pipefail
umask 077
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin   # cron даёт только /usr/bin:/bin, а runuser — в /usr/sbin
DIR=/root/backups/volpen
KEEP_DAYS=14
TS=$(date +%Y-%m-%d_%H%M)
mkdir -p "$DIR"
. /root/volpen.env

# База: --single-transaction — без блокировки игры; пароль через файл, не в командной строке
CNF=$(mktemp); W=$(mktemp -d /tmp/volpen-n8n.XXXXXX); trap 'rm -f "$CNF"; rm -rf "$W"' EXIT
printf '[client]\nuser=%s\npassword=%s\nhost=127.0.0.1\n' "$DB_USER" "$DB_PASSWORD" > "$CNF"
mysqldump --defaults-extra-file="$CNF" --single-transaction --routines --triggers --events \
  --no-tablespaces --default-character-set=utf8mb4 "$DB_NAME" | gzip -9 > "$DIR/db_$TS.sql.gz.part"
mv "$DIR/db_$TS.sql.gz.part" "$DIR/db_$TS.sql.gz"

# n8n: папка с базой SQLite, ключом шифрования и настройками.
# Без storage/ (двоичные данные запусков — там копии вчерашних архивов: сценарий бэкапа читает их с диска,
# и без исключения архив удваивался каждую ночь) и без журналов событий n8nEventLog*.log (для восстановления не нужны).
# Базу SQLite не копируем файлом: n8n пишет в неё каждую минуту, и пара database.sqlite + -wal могла попасть
# в архив несогласованной. Вместо этого — снимок через sqlite3 .backup (одна согласованная база без -wal/-shm).
# sqlite3 запускаем от fastuser (uid 1000 = node в контейнере): если он создаст -wal/-shm, n8n сможет их открыть.
tar -C /opt/volpen -cf - --exclude=n8n/data/storage --exclude='n8n/data/n8nEventLog*' \
  --exclude='n8n/data/database.sqlite*' n8n/data n8n/docker-compose.yml n8n/.env | tar -C "$W" -xf -
chmod 711 "$W" "$W/n8n"
runuser -u fastuser -- sqlite3 /opt/volpen/n8n/data/database.sqlite \
  ".timeout 60000" ".backup '$W/n8n/data/database.sqlite'"
CHK=$(runuser -u fastuser -- sqlite3 "$W/n8n/data/database.sqlite" "PRAGMA integrity_check;")
[ "$CHK" = ok ] || { echo "$(date '+%F %T') FAIL снимок базы n8n: $CHK" >&2; exit 1; }
# права как у оригиналов — чтобы распаковка при восстановлении их не меняла
chmod --reference=/opt/volpen/n8n "$W/n8n"
chown --reference=/opt/volpen/n8n/data/database.sqlite "$W/n8n/data/database.sqlite"
chmod --reference=/opt/volpen/n8n/data/database.sqlite "$W/n8n/data/database.sqlite"
tar -C "$W" -czf "$DIR/n8n_$TS.tar.gz.part" n8n
mv "$DIR/n8n_$TS.tar.gz.part" "$DIR/n8n_$TS.tar.gz"
cp /root/volpen.env "$DIR/volpen.env_$TS"
# n8n (uid 1000 в контейнере, папка смонтирована только для чтения) забирает комплект и копирует на Яндекс Диск
setfacl -m u:1000:r "$DIR/db_$TS.sql.gz" "$DIR/n8n_$TS.tar.gz" "$DIR/volpen.env_$TS"

find "$DIR" -maxdepth 1 -type f \( -name 'db_*' -o -name 'n8n_*' -o -name 'volpen.env_*' \) -mtime +$KEEP_DAYS -delete
echo "$(date '+%F %T') ok db=$(stat -c%s "$DIR/db_$TS.sql.gz") n8n=$(stat -c%s "$DIR/n8n_$TS.tar.gz")"
