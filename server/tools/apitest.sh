#!/bin/bash
# Прогон сценарного теста API на боевой БД (тестовые номера +7999000000X, удаляются до и после)
HOST=root@137.22.150.127
DIR="$(cd "$(dirname "$0")" && pwd)"
scp -q -o BatchMode=yes "$DIR/apitest.js" $HOST:/tmp/mk-apitest.js
ssh -o BatchMode=yes $HOST "docker cp /tmp/mk-apitest.js volpen-n8n:/tmp/mk-apitest.js >/dev/null && docker exec -i -e KEEP=\"$KEEP\" volpen-n8n node /tmp/mk-apitest.js < /root/volpen.env"
