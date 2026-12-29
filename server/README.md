# Сервер игры: вход, игра, дневник, оплата (Robokassa), подписка

С 08.11.2026 всё на одном VPS AdminVPS **137.22.150.127** (`ssh volpen`, ключ `~/.ssh/volpen_hosting`, панель FASTPANEL).
До этого: сайт на Beget, n8n на VPS 31.129.100.142 (novakfml.ru), MySQL на Beget — сервер умер, данные не перенесены (база начата с нуля).

```
Приложение (https://volpen.ru/app — nginx FASTPANEL, файлы /var/www/volpen/data/www/volpen.ru)
   │ POST https://api.volpen.ru/webhook/mk/v1?op=<метод>   (JSON-аргументы, заголовок Authorization: Bearer <токен>)
   ▼
nginx api.volpen.ru (наружу только /webhook/) → n8n в Docker «volpen-n8n», 127.0.0.1:5678, /opt/volpen/n8n
   │ CALL mk_api('<base64 JSON>')      (в base64 нет запятых, которыми узел MySQL режет параметры)
   ▼
MySQL 8.0 на том же сервере (127.0.0.1, база `volpen`) — вся логика в хранимых процедурах

Robokassa ── POST https://api.volpen.ru/webhook/mk/robokassa/result (ResultURL, форма) ──► n8n «MK · Robokassa Result»
   ──► CALL mk_rk_result('<base64 JSON полей>') ──► ответ текстом «OK<InvId>» (200) / «bad request: …» (400) / «error» (500, Robokassa повторит)
```

Сервер (конфиги — в `deploy/`):
- `deploy/n8n-compose.yml` → `/opt/volpen/n8n/docker-compose.yml` (n8n 2.38.6, SQLite в `data/`, ключ шифрования в `.env`).
- `deploy/volpen.ru.includes`, `deploy/api.volpen.ru.includes` → `/etc/nginx/fastpanel2-sites/volpen/` (замена .htaccess; FASTPANEL подключает их в server{}). `.htaccess` nginx не читает.
- Доступ nginx к папкам сайтов — ACL `u:www-data:rX` (FASTPANEL создал их с правами 700).
- Секреты: `/root/volpen.env` (DB_*, N8N_API_KEY, N8N_OWNER_*, id доступов и сценариев; сюда же RK_*, SMTP_*). Вход в редактор n8n: `ssh -L 5678:127.0.0.1:5678 volpen` → http://localhost:5678.
- Бэкап: `deploy/volpen-backup.sh` → `/usr/local/sbin/`, cron 03:30 MSK (`/etc/cron.d/volpen-backup`), `/root/backups/volpen`, 14 дней.
  С 21.11.2026 база n8n попадает в архив снимком `sqlite3 .backup` (от fastuser, с `PRAGMA integrity_check`; при ошибке — FAIL в backup.log, архива n8n нет → упадёт сценарий копии на Диск и придёт письмо), без `-wal`/`-shm`.
- (ОТКЛЮЧЕНО 18.11.2026, см. «Копия бэкапов на Яндекс Диск») Копия бэкапов у Claude (vm-v2-pico): `deploy/volpen-pull.sh` + `volpen-pull-loop.sh` → `~/backups/`, каждый день в 05:00 MSK забирают в `~/backups/volpen` (60 дней), проверяют целостность и свежесть, лог `pull.log`. Ключ `~/.ssh/volpen_backup` — только чтение папки бэкапов (`rrsync -ro` в authorized_keys VPS). cron тут нет — цикл запущен через nohup; после перезагрузки: `nohup setsid ~/backups/volpen-pull-loop.sh >/dev/null 2>&1 &`.
- Восстановление: `CREATE DATABASE …; zcat db_….sql.gz | mysql …` (проверено 08.11: 20 таблиц, 55 процедур, 2 события); n8n — `docker compose down`, **удалить `data/database.sqlite-wal` и `-shm`** (иначе старый журнал наложится на базу из архива), распаковать `n8n_….tar.gz` в `/opt/volpen` и `docker compose up -d`. В архивах по `n8n_2026-11-21_0330` включительно база лежит файлом вместе с `-wal` — их распаковывать как есть (удалять старые `-wal`/`-shm` всё равно).
- В MySQL загружены часовые пояса (`mysql_tzinfo_to_sql`) — без них `CONVERT_TZ(…,'Europe/Moscow')` = NULL и вход падает.
- `mysql` под root читает `/root/.my.cnf` (логин панели) — для пользователя `volpen` запускать с `--no-defaults`.

## Методы API (`?op=`)

| op | Аргументы | Что делает |
|---|---|---|
| `send_code` | email | Код из 6 цифр на почту. Процедура возвращает n8n письмо (колонка `mail`), n8n отправляет его через exim на этом же VPS (креды «MK SMTP» → 127.0.0.1:25 без пароля и TLS; exim подписывает DKIM, селектор `dkim`; от no-reply@volpen.ru — ящика нет, вместо него пересылка в `/etc/exim4/aliases` на novak.fml@yandex.ru: без неё exim отвергает письмо «Sender verify failed»; FASTPANEL может перезаписать файл при правке почты в панели); клиенту код не уходит. Лимиты: раз в минуту (`code_wait`), 5 в час на адрес и 20 в час с IP (`mail_rate`). Письмо не ушло — n8n вызывает `mk_mail_failed(id)` и отвечает 502 `mail_failed`. Адреса `@test.invalid` писем не получают, их код — `login_code` (для автотестов) |
| `login` | email, code, name, agree, tz, ref?, consent_version?, guest_card? | Гостевая карта (`sql/009_guest_card.sql`): `guest_card` — id карты, вытянутой на сайте без входа (её выбирает браузер из открытой колоды, сервер о госте ничего не хранит); записывается первой картой дня, если сегодня у игрока ещё нет карт и есть попытка (тратит попытку, как draw), в ответе `guest_saved`. Вход/регистрация по коду из письма: подходит любой неиспользованный код адреса за 10 минут, после входа все коды адреса гаснут (`bad_code`, `code_expired`, 5 ошибок за 15 мин → `rate`). Старый вариант `{phone, code}` с `login_code` — только пока `settings.phone_login = 1`, иначе `use_email`. Ответ: token, me, new_user, welcomed |
| `tg_login` | init_data, name?, agree?, tz?, ref?, consent_version? | Вход из Telegram Mini App (`sql/007_telegram.sql`): проверка подписи initData (HMAC-SHA256 в MySQL, ключ `secrets.tg_webapp_key`), срок `auth_date` ≤ `tg_auth_max_age` (сутки). Знакомый игрок (`users.tg_id`) входит молча; новый — нужны agree и name, иначе `no_consent`/`bad_name`. Приглашение — args.ref или `start_param` (ссылка `t.me/volpen_game_bot/play?startapp=КОД`). Ошибки `tg_bad`, `tg_expired`, `tg_off` (503, выключатель `settings.tg_login`). Храним только tg_id |
| `tg_link` | init_data, email, code, tz?, agree?, consent_version? | Привязка почты в Telegram (`sql/007_telegram.sql`), код — из письма (`send_code`). T — аккаунт с этим Telegram, S — с этой почтой: только T → почта записывается в T (`attached`); только S → Telegram привязывается к S (`linked`, «уже играю на сайте»); оба → T переносится в S (`merged`, `mk_user_merge`: дневник, попытки по дням (сумма used), колода, приглашения, серия, анкета; главный — S: имя, почта, деньги, подписка; T стирается, запись `user_merge` в audit_log); S = T → `same`. Согласие: для `linked` обязательно `agree=true` (к аккаунту сайта добавляется Telegram ID — данные по редакции v5), иначе `no_consent`; переданное согласие записывается в оставшийся аккаунт, при `merged` без него остаётся более свежее из двух. Ошибки: `no_consent`, `no_account`, `tg_other` (409, у S другой Telegram), `merge_paid` (409, у T платежи/подписка/баланс — объединять вручную). Ответ `{token, result, me}` |
| `remind` | on (bool), hour? (0–23) | Напоминание «Карта дня готова» от бота (`sql/008_tg_remind.sql`), только у аккаунта с Telegram (иначе `no_tg`, 409); `bad_hour`. Настройка хранится по tg_id (`tg_reminders`) — при объединении аккаунтов переезжает вместе с Telegram. Включение снимает отметку «бот заблокирован». В `me` — `remind: {on, hour, blocked}` или null |
| `logout` | — | Отзывает текущий токен |
| `me` | tz? | Профиль, попытки сегодня, серия, анкета 18+. Пояс меняется не чаще раза в сутки |
| `draw` | — | Вытянуть карту: лимит, колода без повторов, запись в дневник |
| `diary` | before? (мс), limit? (≤100) | Дневник страницами, новые сверху |
| `week` | — | Итоги 7 дней по стихиям |
| `note` | uid, note | Заметка к карте (пустая — удалить) |
| `delete` | uid или `all` | Убрать запись(и) из дневника (серия дней сохраняется) |
| `profile` | birth, gender, country / clear | Анкета 18+; младше 18 — не сохраняем |
| `onboarded` | — | Отметить, что «Как играть» показано |
| `extra` | — | «+2 попытки» без оплаты, пока `settings.test_purchases = 1` — только для старых версий приложения; выключить после выкладки v1.2 |
| `wallet` | — | Баланс, подписка, товары, история (оплаты, покупки с баланса, продления, возвраты, корректировки) |
| `pay` | product **или** amount (₽), idem? | Счёт Robokassa. Для товара картой доплачивается то, чего нет на балансе (если хватает — `use_balance`). Ответ: payment, robokassa {url, params} с подписью. В params есть `Receipt` — номенклатура для чека самозанятого (`mk_rk_receipt`: одна позиция, tax none, пополнение = аванс), URL-кодирована один раз и входит в подпись `Login:OutSum:InvId:Receipt:Пароль1:Shp_uid=…`; клиент кодирует ещё раз при переходе (URLSearchParams) |
| `pay_status` | inv | Статус счёта + профиль (приложение опрашивает после возврата с оплаты) |
| `buy` | product, idem? | Покупка с баланса (не хватает — `no_money`) |
| `sub_renew` | on | Галочка «продлевать подписку с баланса» |
| `track` | p (web/android/tg), e: [события, ≤10] | Счётчик воронки (`sql/010_funnel.sql`), без токена: +1 к дневной сумме (день по Москве) для каждого события из списка open, open_new, ref_open, guest_card, guest_save, code_sent, signup, signup_guest, login, card; чужие события молча отбрасываются. Ни пользователя, ни IP не хранит. Клиент шлёт каждое событие не чаще раза в день с устройства (отметки `mk_funnel_v1` в localStorage), поэтому число ≈ устройства. Ответ: counted |

В `me` теперь есть `wallet.balance`, `subscription` (product, ends, renew, days_left, ends_soon), `products` и `payments` {ready, test, topup_min, topup_max}; `attempts.base` = 6 у подписчика.

Ответ всегда `{"ok":true,"data":…}` или `{"ok":false,"error":{"code","message"}}` с HTTP-кодом 400/401/403/404/409/429/500.

## Файлы

- `sql/001_schema.sql` — таблицы этапа 1 (utf8mb4, время UTC).
- `sql/002_api.sql` — функции и процедуры, точка входа `mk_api`, загрузка колоды `mk_cards_sync`. Можно применять повторно.
- `sql/003_retention.sql` — сроки хранения журналов, удаление аккаунта `mk_user_erase` (с оплатами — обезличивание).
- `sql/004_billing_schema.sql` — деньги: `products`, `accounts`, `ledger_tx` + `ledger_entries` (двойная запись), `payments` (id = InvId), `subscriptions`, `secrets`.
- `sql/005_billing_api.sql` — проводки, покупка, счёт с подписью, `mk_rk_result`, событие `mk_billing_hourly` (просрочка счетов, продление/окончание подписок), администратор: `mk_adjust`, `mk_refund`, `mk_check_ledger`.
- `sql/006_email_login.sql` — вход по почте: `users.email`, телефон необязателен, таблица `login_codes` (только хэш кода), настройки `phone_login`, `code_ttl_min`, `test_email_domain`.
- `sql/007_telegram.sql` — вход через Telegram (`tg_login`), привязка почты и объединение аккаунтов (`tg_link`, `mk_user_merge`).
- `sql/008_tg_remind.sql` — напоминания бота: таблица `tg_reminders`, `op remind`, `mk_tg_bot` (события бота и рассылка).
- `sql/009_guest_card.sql` — гостевая карта: `mk_claim_card` (вызывает `mk_op_login`, если пришёл `guest_card`).
- `sql/010_funnel.sql` — счётчик воронки: таблица `funnel_daily` (day, event, platform, n), `op track`. Отчёт: `tools/funnel.sh [дней]`.
- Порядок применения с нуля: 001 → 004 → 005 → 006 → 007 → 008 → 009 → 010 → 002 → 003.
- `n8n/mk-api-v1.json`, `n8n/mk-deck-sync.json`, `n8n/mk-robokassa-result.json` — сценарии n8n («MK · API v1» eQ3doqNX7XlrEDoz, «MK · Колода из predictions.json» — раз в час с volpen.ru, «MK · Robokassa Result»; id на новом сервере — в /root/volpen.env (N8N_WF_*)).
- `tools/dbq.sh` — выполнить SQL на базе: `tools/dbq.sh sql/002_api.sql` или `echo "SELECT …" | tools/dbq.sh -`.
- `tools/funnel.sh [дней=7]` — воронка из своего счётчика по дням и платформам + сводка «без аккаунта → карта гостя → … → регистрация».
- `tools/apitest.sh` — сценарный тест API на базе (91 проверка, адреса apitest-N@test.invalid и счётчик с платформой test, удаляются после).
- `tools/billtest.sh` — тест денег (51 проверка: подпись, подделки уведомлений, повторы, баланс, подписка, продление, возврат, удаление; адреса billtest-N@test.invalid). Без паролей Robokassa ставит временные и убирает.
- `tools/rk_secrets.sh` — пароли Robokassa из `/root/volpen.env` (строки `RK_LOGIN`, `RK_TEST_PASS1`, `RK_TEST_PASS2`, позже `RK_PASS1`, `RK_PASS2`) → таблица `secrets`. Пароли не печатает.
- `tools/smtp_secret.sh` — пароль ящика из `/root/volpen.env` (`SMTP_PASS`, `SMTP_USER`) → SMTP-доступ n8n «MK SMTP» (r3ahgLRqbbvrMtIz). Пароль не печатает.
- `tools/n8n.sh` — вызов API n8n: `tools/n8n.sh GET /api/v1/workflows`.

Пароль БД и ключ n8n лежат только на VPS в `/root/volpen.env` (chmod 600); скрипты передают их через stdin.

## Настройки (`settings`)

`login_code` (тестовый код), `phone_login` (1 = старый вход по телефону ещё работает), `code_ttl_min` (10), `test_email_domain` (test.invalid), `base_attempts` (3), `extra_attempts` (2), `bonus_attempts` (1), `session_days` (90), `default_tz`, `test_purchases`, `deck_version`,
`rk_test` (1 = счета с IsTest=1), `rk_hash` (sha256 | md5 — как в настройках магазина), `topup_min`/`topup_max` (копейки), `payment_ttl_hours` (24), `sub_remind_days` (3).
Telegram: `tg_login` (1 = вход включён), `tg_auth_max_age` (86400), `tg_remind` (1 = рассылка напоминаний идёт), `tg_remind_batch` (100 за порцию), `tg_remind_window` (3 часа после выбранного — если сервер лежал).

Цены и права — в таблице `products` (extra2 99 ₽, sub_month 299 ₽ / 30 дней, sub_year 1 990 ₽ / 365 дней; права `{"daily_attempts": 6}`).

## Деньги: что важно

- Пароли Robokassa — в таблице `secrets` (не в коде и не в n8n): платной лицензии n8n на переменные нет, а доступ сценариев к окружению на общем сервере не включаем. Подпись считает БД.
- Robokassa в тесте: ссылка с `IsTest=1`, пароли тестовые. Тестовое уведомление по боевому счёту отклоняется (`test_for_real`) — IsTest не входит в подпись ссылки.
- Уведомление проверяется: подпись по паролю №2, Shp_uid = владелец счёта, сумма. Повтор не начисляет второй раз. E-mail плательщика не сохраняется.
- Отказы уведомлений пишутся в `audit_log` (action `rk_result_rejected`, причина в `reason`).
- Возврат денег делается в кабинете Robokassa, в учёте — `CALL mk_refund(InvId, NULL, 'причина', 'operator:кто')`.

## Подводные камни

- `ORDER BY RANDOM_BYTES()` в этой версии MySQL вычисляется один раз — карты шли бы по алфавиту. Карта выбирается случайным смещением (`LIMIT n, 1`).
- В базе по умолчанию не строгий режим и кодировка utf8mb3: процедуры создаются под STRICT (tools/dbq.sh), таблицы — utf8mb4.
- Пояс сессии n8n — MSK: время переводим в миллисекунды через `mk_ms()`, не через `UNIX_TIMESTAMP`.
- Успешные запуски «MK · API v1» в n8n не сохраняются (адреса, коды и токены не копятся), ошибочные — сохраняются.
- Удаление и корректировка (`mk_user_erase`, `mk_adjust`) принимают почту или (у старых аккаунтов) телефон.

## Яндекс Метрика (с 15.11.2026, сайт v1.5)
Счётчик 114266783, код — `app/metrika.js` (подключён в `app/index.html` и на лендинге). Грузится только после «Принять» в баннере cookie
(выбор — localStorage `volpen_cookie_v1` = yes/no, общий для лендинга и игры; отключить — кнопка в privacy.html#cookies). Вебвизор выключен.
Цели (тип «JavaScript-событие», идентификаторы):

| Цель | Где | Параметры |
|---|---|---|
| `play_click` | лендинг, кнопки «Играть» | — |
| `apk_click` | лендинг, «Скачать APK» | — |
| `code_sent` | письмо с кодом отправлено (форма входа) | — |
| `signup` / `login` | вход по коду: новый игрок / вернувшийся; параметр guest: true — до входа тянул гостевую карту | — |
| `tg_link` | в Telegram привязана почта; параметр result: attached / linked / merged / same | — |
| `remind` | включено/выключено/сменено время напоминания бота | on, hour |
| `card` | карта перевёрнута | — |
| `guest_card` | гость (без входа) перевернул карту | — |
| `guest_save` | гость нажал «Сохранить в дневник» | — |
| `pay_open` | открыто окно покупки | what: extra2 / subscription / topup |
| `pay_redirect` | уход на страницу Robokassa | order_price, currency, purpose, product |
| `pay_success` | оплата подтверждена после возврата | order_price, currency, purpose, product |
| `buy_balance` | покупка с баланса | product |
| `share` | «Поделиться» картой / неделей | what: card / week |
| `invite` | ссылка-приглашение | — |
| `erase` | аккаунт удалён | — |

## Копия бэкапов на Яндекс Диск (n8n, с 16.11.2026)
- Сценарий «MK · Бэкап на Яндекс Диск» (VQS1kNdNapk1exYT, `n8n/mk-backup-yadisk.json`): каждый день в 03:45 читает комплект за сегодня
  из `/home/node/.n8n-files/backups` (= `/root/backups/volpen`, смонтирована только для чтения, права — ACL u:1000:r, их ставит `volpen-backup.sh`),
  проверяет, что есть все три файла (db_, n8n_, volpen.env_), кладёт их по WebDAV в папку Диска `/МОЯ/volpen`, проверяет HEAD,
  удаляет копии старше 60 дней (имена с `_0330` — ночные; ручные бэкапы с другим временем не чистятся).
  Доступ — Basic Auth «Яндекс Диск (WebDAV)»: логин Яндекса + пароль приложения «Файлы (WebDAV)». Ручной запуск — узел «Запуск вручную»
  в редакторе или `docker exec -e N8N_RUNNERS_BROKER_PORT=5699 volpen-n8n n8n execute --id=VQS1kNdNapk1exYT` (из CLI письмо об ошибке не уходит).
- Сценарий «MK · Ошибки на почту» (zKBTgok43GrwTzRp, `n8n/mk-errors-mail.json`, должен быть активен): письмо на novak.fml@yandex.ru,
  если упал сценарий, у которого он указан как errorWorkflow (сейчас — бэкап на Диск).
- Доступ n8n «Яндекс Диск (WebDAV)» id zxU6QBD8ftE0kOwE (логин novak.fml). Сценарий активен с 18.11.2026; первый прогон вручную 18.11 — комплект на Диске, sha256 совпали.
- **WebDAV Яндекса медленный: ~16 КБ/с на загрузку** (замер 21.11.2026). Таймаут узла «Загрузить на Диск» с 21.11 — 30 мин (1800000 мс; было 300 с) → предел ~28 МБ за ночь, комплект сейчас ~0,3 МБ.
  20–21.11 сценарий падал по таймауту (ECONNABORTED) из-за снежного кома: n8n хранит двоичные данные запусков в `n8n/data/storage`,
  туда попадала копия вчерашнего архива, и он целиком входил в сегодняшний n8n_*.tar.gz (0,5 → 1,2 → 3,6 → 8 → 17 МБ).
  С 21.11 `volpen-backup.sh` не берёт `n8n/data/storage` и `n8nEventLog*.log` (архив ~1,2 МБ). Если архив снова растёт — смотреть `tar tzvf … | sort -k3 -n -r | head`.
- Раньше копия скачивалась на машину Claude (Амстердам) — это трансграничная передача; 18.11.2026 отключено: цикл остановлен, копии и ключ удалены, строка rrsync убрана из authorized_keys VPS (бэкап /root/backups/authorized_keys.bak-*).

## Telegram (бот @volpen_game_bot, с 17.11.2026)

- Токен — `/root/volpen.env` (`TG_BOT_TOKEN`). В базу кладётся только производный ключ `secrets.tg_webapp_key` = HEX(HMAC_SHA256("WebAppData", токен)): `tools/tg_secret.sh` (заодно сверяет SQL-функцию `mk_hmac_sha256` с node crypto).
- Тест: `tools/tgtest.sh` (75 проверок: HMAC по RFC 4231, url-раскодирование, вход, подмена/срок подписи, startapp, выключатель, удаление аккаунта по `init_data`, привязка почты `tg_link`: attached/linked/merged/same, no_account, tg_other, merge_paid, согласие v5 при linked/merged; напоминания: час, серия, уже сыграл, блокировка бота, «Не напоминать», выключатель, объединение, удаление). Тик в тесте ограничен тестовыми tg_id (`only`), чтобы не забрать напоминания настоящих игроков. Почты тестов — tgtest-N@test.invalid. Тестовые tg_id 8999000000001…
- `op erase` для аккаунта без почты (только Telegram) принимает `{init_data}` того же пользователя Telegram.
- **Блокировки в РФ (проверено 17.11.2026):** `api.telegram.org` по DNS = 149.154.166.110 — с VPS таймаут; отвечает 149.154.167.220. Закреплено в `/etc/hosts` хоста (бэкап `/etc/hosts.bak-*`) и в `extra_hosts` контейнера n8n (`deploy/n8n-compose.yml`). Проверка другого адреса: `curl --resolve api.telegram.org:443:<ip> https://api.telegram.org/bot0:x/getMe` → 401.
- **Входящие вебхуки от Telegram до VPS НЕ доходят** (setWebhook → getWebhookInfo: «Connection timed out»), поэтому бот забирает обновления сам (`getUpdates`), вебхук не ставить (иначе getUpdates вернёт 409).
- **Бот = опросчик + n8n.** Служба `volpen-tg-poller` (`deploy/volpen-tg-poller.py` → `/usr/local/sbin/`, unit `deploy/volpen-tg-poller.service`, DynamicUser) держит long polling и шлёт каждое обновление в n8n `http://127.0.0.1:5678/webhook/mk/tg` с заголовком `X-Volpen-Secret`. Сценарий «MK · Telegram бот» (`n8n/mk-tg-bot.json`, id в `/root/volpen.env` N8N_WF_TG_BOT; секрет в коде узла подставляется при загрузке вместо `%%TG_POLL_SECRET%%`) отвечает `{actions:[{method, params}]}`, опросчик выполняет их (белый список методов). Токен — только у опросчика: `/etc/volpen/tg-poller.env` (root 600: TG_BOT_TOKEN, TG_POLL_SECRET, TG_ALERT_EMAIL). Снаружи `/webhook/mk/tg` закрыт в nginx (404). Нет связи с Telegram 30 мин — письмо на TG_ALERT_EMAIL через локальный exim. Логи: `journalctl -u volpen-tg-poller`.
- Тексты бота (/start, /help, /privacy, ответ на прочее) — в коде узла «Ответ бота». Команды, описание, короткое описание и кнопка меню «Играть» → `https://volpen.ru/app/?tg=1` заданы через Bot API (setMyCommands, setMyDescription, setMyShortDescription, setChatMenuButton) 18.11.
- **Напоминание «Карта дня готова» (с 18.11.2026).** Игрок включает его в профиле игры (только в Telegram) и выбирает час (06:00–23:00 по своему поясу `users.tz`). С v1.13 (20.11.2026) после открытой карты под ней появляется «Напомнить завтра о карте дня?» с часом, в который человек играет сейчас (ночью — 10:00): только если напоминания ещё ни разу не настраивались (`me.remind` = null); «Не надо» — снова не раньше чем через 7 дней, после двух отказов больше не предлагаем (отметки `remindAsk` на устройстве). В счётчике воронки — `remind_ask` / `remind_yes`. Если игра открыта не из чата с ботом (`allows_write_to_pm` = false), клиент сначала просит разрешение `requestWriteAccess`. Опросчик раз в минуту (`TG_TICK_SEC`, 0 — выключить) шлёт в n8n `{"volpen":"tick"}`; узел «CALL mk_tg_bot» отбирает тех, у кого наступил час (окно `tg_remind_window`), кто сегодня ещё не тянул карту и кому сегодня не писали; день отмечается сразу (не больше одного сообщения в день — даже если отправка сорвалась). Текст (3 варианта по дням + серия, если ≥ 2 дней) и кнопки «Играть» / «Не напоминать» — в узле «Ответ бота». Порции по `tg_remind_batch`, пока `more`; пауза 50 мс между сообщениями.
- Блокировка: `my_chat_member` kicked → `tg_reminders.blocked_at`; ответ 403 на отправку → опросчик шлёт `{"volpen":"blocked","chat_ids":[…]}`; любое сообщение боту, повторный запуск (member) или включение в игре снимают отметку. chat_id в журнал опросчика не пишутся.
- Выключить рассылку всем: `UPDATE settings SET v='0' WHERE k='tg_remind'`.
