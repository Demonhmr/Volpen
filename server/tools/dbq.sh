#!/bin/bash
# Использование: tools/dbq.sh file.sql   или   echo "SELECT 1" | tools/dbq.sh -
# Копирует dbq.js в контейнер n8n на VPS и прогоняет SQL. Пароль идёт через stdin, не через аргументы.
set -e
HOST=root@137.22.150.127
DIR="$(cd "$(dirname "$0")" && pwd)"
SQL=$( [ "$1" = "-" ] || [ -z "$1" ] && cat || cat "$1" )
scp -q -o BatchMode=yes "$DIR/dbq.js" $HOST:/tmp/mk-dbq.js
{ printf '%s\n---SQL---\n' ""; printf '%s\n' "$SQL"; } | ssh -o BatchMode=yes $HOST "docker cp /tmp/mk-dbq.js volpen-n8n:/tmp/mk-dbq.js >/dev/null && { cat /root/volpen.env; cat; } | docker exec -i -e VERBOSE=\"$VERBOSE\" -e CONTINUE=\"$CONTINUE\" volpen-n8n node /tmp/mk-dbq.js"
