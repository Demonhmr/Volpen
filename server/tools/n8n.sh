#!/bin/bash
# Вызов API n8n с ключом из /root/volpen.env на VPS (ключ не покидает сервер).
# Использование: tools/n8n.sh METHOD /api/v1/... [файл-тела.json | -]
HOST=root@137.22.150.127
M="$1"; P="$2"; F="$3"
if [ -n "$F" ]; then BODY=$( [ "$F" = "-" ] && cat || cat "$F" ); else BODY=""; fi
printf '%s' "$BODY" | ssh -o BatchMode=yes $HOST "K=\$(sed -n 's/^N8N_API_KEY=//p' /root/volpen.env | tr -d '\r'); \
  if [ -n \"$F\" ]; then curl -s -X $M -H \"X-N8N-API-KEY: \$K\" -H 'Content-Type: application/json' --data-binary @- 'http://127.0.0.1:5678$P'; \
  else curl -s -X $M -H \"X-N8N-API-KEY: \$K\" 'http://127.0.0.1:5678$P'; fi"
