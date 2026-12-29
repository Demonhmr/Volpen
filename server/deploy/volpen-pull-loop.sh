#!/bin/bash
# Раз в сутки в 05:00 по Москве (бэкап на сервере — в 03:30 MSK) запускает volpen-pull.sh.
# cron и systemd-таймеров у этого пользователя нет, поэтому — фоновый процесс:
#   nohup setsid ~/backups/volpen-pull-loop.sh >/dev/null 2>&1 &
# После перезагрузки компьютера его нужно запустить снова (проверка: pgrep -f volpen-pull-loop).
export TZ=Europe/Moscow
while true; do
  now=$(date +%s)
  next=$(date -d 'today 05:00' +%s)
  [ "$next" -le "$now" ] && next=$(date -d 'tomorrow 05:00' +%s)
  sleep $(( next - now ))
  "$HOME/backups/volpen-pull.sh"
done
