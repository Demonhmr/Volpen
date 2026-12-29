#!/usr/bin/env python3
"""Бот @volpen_game_bot: опросчик Telegram для «Волпень».

Почему так: входящие вебхуки от Telegram до VPS в РФ не доходят (17.11.2026: «Connection timed out»),
поэтому обновления забираем сами (getUpdates, long polling) и передаём в n8n по локальному адресу.
n8n отвечает списком действий {"actions": [{"method": "sendMessage", "params": {...}}]} — их выполняет этот скрипт.
Токен бота знает только он (EnvironmentFile /etc/volpen/tg-poller.env), в n8n и в базе токена нет.

Напоминания «Карта дня готова»: отдельный поток раз в TICK_SEC секунд шлёт в n8n {"volpen": "tick"}; в ответе — готовые
сообщения ({actions, more}). Если Telegram ответил 403 (игрок заблокировал бота) или 400 chat not found (не разрешал писать), шлём {"volpen": "blocked", "chat_ids": [...]},
чтобы база перестала ему писать. chat_id в журнал не пишем — только количества.

Переменные: TG_BOT_TOKEN, TG_POLL_SECRET (заголовок X-Volpen-Secret для n8n),
N8N_TG_URL (по умолчанию http://127.0.0.1:5678/webhook/mk/tg), TG_ALERT_EMAIL (куда писать, если связь пропала надолго).
Логи — journald: journalctl -u volpen-tg-poller. Токен в логи не попадает.
"""
import json
import os
import smtplib
import threading
import time
import urllib.error
import urllib.request
from email.message import EmailMessage

TOKEN = os.environ["TG_BOT_TOKEN"]
SECRET = os.environ["TG_POLL_SECRET"]
N8N = os.environ.get("N8N_TG_URL", "http://127.0.0.1:5678/webhook/mk/tg")
ALERT_TO = os.environ.get("TG_ALERT_EMAIL", "")
API = "https://api.telegram.org/bot" + TOKEN + "/"
ALLOWED_UPDATES = ["message", "callback_query", "my_chat_member"]
# что n8n может попросить сделать от имени бота
ALLOWED_METHODS = {"sendMessage", "sendPhoto", "answerCallbackQuery", "editMessageText", "editMessageReplyMarkup",
                   "deleteMessage", "setMyCommands", "setChatMenuButton"}
ALERT_AFTER = 30 * 60   # секунд без связи с Telegram до письма
TICK_SEC = int(os.environ.get("TG_TICK_SEC", "60"))   # как часто спрашивать n8n про напоминания (0 — не спрашивать)
SEND_GAP = 0.05                                       # пауза между сообщениями рассылки (лимит Telegram ~30 в секунду)


def log(*a):
    print(*a, flush=True)


def tg(method, params, timeout=20):
    req = urllib.request.Request(API + method, data=json.dumps(params).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:   # 4xx/5xx Telegram отдаёт с JSON-описанием
        try:
            return json.load(e)
        except Exception:
            return {"ok": False, "error_code": e.code, "description": "HTTP %s" % e.code}


def n8n_call(payload):
    """POST в n8n → (actions, more)."""
    req = urllib.request.Request(N8N, data=json.dumps(payload).encode(),
                                 headers={"Content-Type": "application/json", "X-Volpen-Secret": SECRET})
    with urllib.request.urlopen(req, timeout=30) as r:
        body = r.read()
    if not body.strip():
        return [], False
    d = json.loads(body)
    if not isinstance(d, dict):
        return [], False
    acts = d.get("actions")
    return (acts if isinstance(acts, list) else []), bool(d.get("more"))


def to_n8n(update):
    return n8n_call(update)[0]


def run_action(a):
    """Выполнить действие. Возвращает chat_id, если Telegram ответил 403 (бот заблокирован), иначе None."""
    m, p = a.get("method"), a.get("params") or {}
    if m not in ALLOWED_METHODS:
        log("пропуск: метод не разрешён:", m)
        return None
    for _ in range(3):
        try:
            r = tg(m, p)
        except Exception as e:
            log("ошибка", m, type(e).__name__)
            return None
        if r.get("ok"):
            return None
        retry = (r.get("parameters") or {}).get("retry_after")
        if r.get("error_code") == 429 and retry:
            time.sleep(min(int(retry), 30))
            continue
        if r.get("error_code") == 403 or (r.get("error_code") == 400 and "chat not found" in str(r.get("description", ""))):
            return p.get("chat_id")      # игрок заблокировал бота или не разрешал ему писать — это нормально
        log("ошибка", m, r.get("error_code"), r.get("description"))
        return None
    return None


def run_actions(acts, gap=0.0):
    blocked = []
    for a in acts:
        if isinstance(a, dict):
            c = run_action(a)
            if c is not None:
                blocked.append(c)
            if gap:
                time.sleep(gap)
    if blocked:
        log("боту нельзя писать %d получателям (403 / chat not found) — сообщаем базе" % len(blocked))
        try:
            n8n_call({"volpen": "blocked", "chat_ids": blocked})
        except Exception as e:
            log("n8n не принял список заблокировавших:", e)


def reminder_loop():
    """Раз в TICK_SEC: кому пора напомнить о карте дня. Пока n8n отвечает more=true — сразу следующая порция."""
    time.sleep(10)
    while True:
        started = time.time()
        try:
            for _ in range(50):   # не больше 50 порций подряд
                acts, more = n8n_call({"volpen": "tick"})
                if acts:
                    log("напоминания: отправляем %d" % len(acts))
                    run_actions(acts, SEND_GAP)
                if not more:
                    break
        except Exception as e:
            log("тик напоминаний не удался:", type(e).__name__, e)
        time.sleep(max(5, TICK_SEC - (time.time() - started)))


def alert(text):
    if not ALERT_TO:
        return
    try:
        msg = EmailMessage()
        msg["From"] = "Волпень <no-reply@volpen.ru>"
        msg["To"] = ALERT_TO
        msg["Subject"] = "Волпень: бот Telegram — " + text
        msg.set_content(text + "\n\nПодробности: journalctl -u volpen-tg-poller на VPS.\n"
                        "Частая причина — заблокирован адрес api.telegram.org (см. server/README, раздел Telegram).")
        with smtplib.SMTP("127.0.0.1", 25, timeout=20) as s:
            s.send_message(msg)
        log("письмо отправлено:", text)
    except Exception as e:
        log("письмо не ушло:", type(e).__name__, e)


def main():
    offset = None
    fails = 0
    last_ok = time.time()
    alerted = False
    log("старт, n8n:", N8N)
    if TICK_SEC > 0:
        threading.Thread(target=reminder_loop, name="reminders", daemon=True).start()
    while True:
        try:
            params = {"timeout": 50, "allowed_updates": ALLOWED_UPDATES}
            if offset is not None:
                params["offset"] = offset
            r = tg("getUpdates", params, timeout=65)
        except Exception as e:   # нет сети, таймаут, блокировка
            r = {"ok": False, "description": type(e).__name__ + ": " + str(e)}
        if not r.get("ok"):
            fails += 1
            log("getUpdates не удался (%d подряд): %s %s" % (fails, r.get("error_code", ""), r.get("description")))
            if not alerted and time.time() - last_ok > ALERT_AFTER:
                alert("нет связи с Telegram больше %d минут" % (ALERT_AFTER // 60))
                alerted = True
            time.sleep(min(60, 2 ** min(fails, 6)))
            continue
        if alerted:
            alert("связь с Telegram восстановилась")
        fails, last_ok, alerted = 0, time.time(), False
        for u in r.get("result", []):
            actions = None
            for attempt in range(5):
                try:
                    actions = to_n8n(u)
                    break
                except Exception as e:
                    log("n8n не принял обновление %s (попытка %d): %s" % (u.get("update_id"), attempt + 1, e))
                    time.sleep(2 ** attempt)
            if actions is None:
                log("обновление %s пропущено после 5 попыток" % u.get("update_id"))
            else:
                run_actions(actions)
            offset = u["update_id"] + 1   # подтверждаем Telegram, что обработали


if __name__ == "__main__":
    main()
