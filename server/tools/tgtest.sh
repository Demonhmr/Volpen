#!/bin/bash
# Прогон теста входа через Telegram на боевой БД (тестовые tg_id 8999000000001…, удаляются до и после)
HOST=root@137.22.150.127
DIR="$(cd "$(dirname "$0")" && pwd)"
scp -q -o BatchMode=yes "$DIR/tgtest.js" $HOST:/tmp/mk-tgtest.js
ssh -o BatchMode=yes $HOST "docker cp /tmp/mk-tgtest.js volpen-n8n:/tmp/mk-tgtest.js >/dev/null && docker exec -i -e KEEP=\"$KEEP\" volpen-n8n node /tmp/mk-tgtest.js < /root/volpen.env"
