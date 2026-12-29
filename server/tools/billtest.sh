#!/bin/bash
# Сценарный тест денег на боевой БД (номера +7999000001X, все их данные удаляются до и после)
HOST=root@137.22.150.127
DIR="$(cd "$(dirname "$0")" && pwd)"
scp -q -o BatchMode=yes "$DIR/billtest.js" $HOST:/tmp/mk-billtest.js
ssh -o BatchMode=yes $HOST "docker cp /tmp/mk-billtest.js volpen-n8n:/tmp/mk-billtest.js >/dev/null && docker exec -i -e KEEP=\"$KEEP\" volpen-n8n node /tmp/mk-billtest.js < /root/volpen.env"
