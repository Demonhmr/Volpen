#!/bin/bash
# Воронка по дням из своего счётчика (010_funnel.sql). Использование: tools/funnel.sh [дней=7]
# Числа — устройства, дошедшие до шага за день (каждое событие считается не чаще раза в день с устройства).
DAYS=${1:-7}
DIR="$(cd "$(dirname "$0")" && pwd)"
echo "SELECT day, event, platform, n FROM funnel_daily WHERE platform <> 'test' AND day > DATE(UTC_TIMESTAMP() + INTERVAL 3 HOUR) - INTERVAL $((DAYS)) DAY ORDER BY day" \
 | "$DIR/dbq.sh" - | python3 -c '
import json, sys
rows = json.loads(sys.stdin.read() or "[]")
steps = [("open", "открыли"), ("open_new", "без акк."), ("ref_open", "по приглаш."), ("guest_card", "карта гостя"), ("guest_save", "«сохранить»"),
         ("code_sent", "код"), ("signup", "регистр."), ("signup_guest", "из них гост."), ("login", "вход"), ("card", "играли"),
         ("remind_ask", "напом.: спросили"), ("remind_yes", "напом.: да")]
plats = ["web", "android", "tg"]
data = {}
for r in rows:
    data.setdefault(str(r["day"])[:10], {}).setdefault(r["event"], {})[r["platform"]] = int(r["n"])
if not data:
    print("Данных пока нет"); sys.exit()
w = max(len(t) for _, t in steps) + 1
for day in sorted(data):
    print("\n" + day + "  " + "".join(p.rjust(9) for p in plats) + "    всего")
    for ev, title in steps:
        v = [data[day].get(ev, {}).get(p, 0) for p in plats]
        print("  " + title.ljust(w) + "".join(str(x).rjust(9) for x in v) + str(sum(v)).rjust(9))
tot = {}
for d in data.values():
    for ev, pv in d.items():
        tot[ev] = tot.get(ev, 0) + sum(pv.values())
nw = tot.get("open_new", 0)
if nw:
    print("\nЗа %d дн.: без аккаунта %d → карта гостя %d (%.0f%%) → «сохранить» %d → код %d → регистраций %d (%.0f%% от открывших без аккаунта)"
          % (len(data), nw, tot.get("guest_card", 0), 100 * tot.get("guest_card", 0) / nw, tot.get("guest_save", 0),
             tot.get("code_sent", 0), tot.get("signup", 0), 100 * tot.get("signup", 0) / nw))
'
