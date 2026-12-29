-- MK — напоминание «Карта дня готова» от бота @volpen_game_bot (этап 5 Telegram).
-- Применение: tools/dbq.sh sql/008_tg_remind.sql (можно повторно), затем 002 и 003 (там mk_me, роут remind, удаление).
-- Порядок с нуля: 001 → 004 → 005 → 006 → 007 → 008 → 002 → 003.
--
-- Как работает: опросчик volpen-tg-poller раз в минуту шлёт в n8n {"volpen":"tick"} → n8n вызывает mk_tg_bot({kind:'tick'})
-- → процедура отбирает тех, у кого по их часовому поясу наступил выбранный час, кто сегодня ещё не тянул карту
-- и кому сегодня ещё не писали; отмечает день (не больше одного сообщения в день, даже если отправка сорвётся) и
-- отдаёт список chat_id (= tg_id в личном чате). Тексты сообщений — в n8n («MK · Telegram бот»).
-- Строка напоминания привязана к tg_id, а не к аккаунту: при объединении аккаунтов (mk_user_merge) tg_id переезжает —
-- и настройка вместе с ним. При удалении аккаунта строка удаляется (003, mk_user_erase_uid).

CREATE TABLE IF NOT EXISTS tg_reminders (
  tg_id      BIGINT UNSIGNED  NOT NULL PRIMARY KEY,
  enabled    TINYINT(1)       NOT NULL DEFAULT 1,
  hour       TINYINT UNSIGNED NOT NULL DEFAULT 10,      -- местный час игрока (по users.tz)
  last_day   DATE             NULL,                     -- местный день, за который уже напомнили (или он сыграл сам)
  sent_at    DATETIME(3)      NULL,                     -- когда последний раз отдали сообщение на отправку
  blocked_at DATETIME(3)      NULL,                     -- игрок остановил/заблокировал бота: не пишем, пока не вернётся
  updated_at DATETIME(3)      NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  KEY ix_tgr_due (enabled, blocked_at, hour)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
INSERT IGNORE INTO settings (k, v, note) VALUES
  ('tg_remind',       '1',  '1 = бот присылает напоминание «Карта дня готова» (выключатель рассылки)'),
  ('tg_remind_batch', '100', 'Сколько напоминаний отдавать опросчику за один раз'),
  ('tg_remind_window','3',  'Сколько часов после выбранного часа ещё можно напомнить (если сервер лежал)')
-- ;;

-- ===================== op remind: включить / выключить, час =====================
DROP PROCEDURE IF EXISTS mk_op_remind
-- ;;
-- args: on (bool), hour (0–23, необязательно — тогда прежний или 10). Только для аккаунта с Telegram.
CREATE PROCEDURE mk_op_remind(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_tg BIGINT UNSIGNED;
  DECLARE v_on TINYINT;
  DECLARE v_hour_s VARCHAR(2000);
  DECLARE v_hour INT DEFAULT NULL;
  DECLARE v_me JSON;
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  SELECT tg_id INTO v_tg FROM users WHERE id = v_uid;
  IF v_tg IS NULL THEN CALL mk_fail('no_tg'); END IF;
  IF COALESCE(JSON_TYPE(JSON_EXTRACT(p_req, '$.args.on')), '') <> 'BOOLEAN' THEN CALL mk_fail('bad_request'); END IF;
  SET v_on = JSON_EXTRACT(p_req, '$.args.on') = CAST('true' AS JSON);
  SET v_hour_s = mk_jstr(p_req, '$.args.hour');
  IF v_hour_s IS NOT NULL THEN
    IF v_hour_s NOT REGEXP '^[0-9]{1,2}$' OR CAST(v_hour_s AS UNSIGNED) > 23 THEN CALL mk_fail('bad_hour'); END IF;
    SET v_hour = CAST(v_hour_s AS UNSIGNED);
  END IF;
  -- включение = игрок только что разрешил боту писать (requestWriteAccess) → снимаем отметку о блокировке.
  -- last_day: если включили (или сменили час) сегодня — напоминание сегодня ещё может прийти.
  INSERT INTO tg_reminders (tg_id, enabled, hour) VALUES (v_tg, v_on, COALESCE(v_hour, 10))
  ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), hour = COALESCE(v_hour, hour),
                          blocked_at = IF(VALUES(enabled) = 1, NULL, blocked_at), updated_at = UTC_TIMESTAMP(3);
  CALL mk_me(v_uid, v_me);
  SET p_resp = JSON_OBJECT('me', v_me);
END
-- ;;

-- ===================== бот: события и рассылка =====================
DROP PROCEDURE IF EXISTS mk_tg_bot
-- ;;
-- Вход — base64 JSON {kind, ...} от сценария «MK · Telegram бот». Выход — одна строка body (JSON).
--   seen {tg_id}        — игрок написал боту / снова запустил его: можно писать
--   kicked {tg_id}      — игрок остановил бота (my_chat_member: kicked)
--   blocked {ids:[…]}   — отправка вернула 403 (опросчик собирает такие chat_id)
--   remind_off {tg_id}  — кнопка «Не напоминать» под напоминанием
--   tick {only?:[lo,hi]} — кому пора напомнить: {due:[{chat, streak}], more}; only — диапазон tg_id (для tools/tgtest.sh,
--                         чтобы тест не «съедал» напоминания настоящих игроков)
--   none                — ничего
CREATE PROCEDURE mk_tg_bot(IN p_b64 LONGTEXT)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_raw LONGTEXT;
  DECLARE v_req JSON;
  DECLARE v_kind VARCHAR(20);
  DECLARE v_tg BIGINT UNSIGNED;
  DECLARE v_n INT DEFAULT 0;
  DECLARE v_batch INT;
  DECLARE v_window INT;
  DECLARE v_lo, v_hi BIGINT UNSIGNED DEFAULT NULL;
  DECLARE v_done INT DEFAULT 0;
  DECLARE c_tg, c_uid BIGINT UNSIGNED;
  DECLARE c_day DATE;
  DECLARE v_cnt INT;
  DECLARE v_played TINYINT;
  DECLARE v_due JSON;
  DECLARE v_msg TEXT;
  DECLARE cur CURSOR FOR SELECT tg_id, uid, d FROM mk_tmp_due WHERE played = 0 ORDER BY tg_id;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_done = 1;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_msg = MESSAGE_TEXT;
    ROLLBACK;
    INSERT INTO api_errors (op, sql_state, errno, message) VALUES ('tg_bot', 'HY000', 0, LEFT(v_msg, 500));
    SELECT JSON_OBJECT('ok', FALSE) AS body;
  END;

  SET v_raw = CONVERT(FROM_BASE64(p_b64) USING utf8mb4);
  IF v_raw IS NULL OR NOT JSON_VALID(v_raw) THEN SET v_raw = '{}'; END IF;
  SET v_req = CAST(v_raw AS JSON);
  SET v_kind = LEFT(mk_jstr(v_req, '$.kind'), 20);
  SET v_tg = IF(mk_jstr(v_req, '$.tg_id') REGEXP '^[0-9]{1,20}$', CAST(mk_jstr(v_req, '$.tg_id') AS UNSIGNED), NULL);

  IF v_kind = 'seen' AND v_tg IS NOT NULL THEN
    UPDATE tg_reminders SET blocked_at = NULL, updated_at = UTC_TIMESTAMP(3) WHERE tg_id = v_tg AND blocked_at IS NOT NULL;
    SELECT JSON_OBJECT('ok', TRUE) AS body;

  ELSEIF v_kind = 'kicked' AND v_tg IS NOT NULL THEN
    UPDATE tg_reminders SET blocked_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3) WHERE tg_id = v_tg;
    SELECT JSON_OBJECT('ok', TRUE) AS body;

  ELSEIF v_kind = 'remind_off' AND v_tg IS NOT NULL THEN
    UPDATE tg_reminders SET enabled = 0, updated_at = UTC_TIMESTAMP(3) WHERE tg_id = v_tg;
    SELECT JSON_OBJECT('ok', TRUE) AS body;

  ELSEIF v_kind = 'blocked' AND JSON_TYPE(JSON_EXTRACT(v_req, '$.ids')) = 'ARRAY' THEN
    UPDATE tg_reminders r
      JOIN JSON_TABLE(JSON_EXTRACT(v_req, '$.ids'), '$[*]' COLUMNS (id BIGINT UNSIGNED PATH '$' NULL ON ERROR)) j ON j.id = r.tg_id
       SET r.blocked_at = UTC_TIMESTAMP(3), r.updated_at = UTC_TIMESTAMP(3);
    SELECT JSON_OBJECT('ok', TRUE, 'n', ROW_COUNT()) AS body;

  ELSEIF v_kind = 'tick' THEN
    IF COALESCE(mk_setting('tg_remind'), '0') <> '1' THEN
      SELECT JSON_OBJECT('ok', TRUE, 'due', JSON_ARRAY(), 'more', FALSE) AS body;
    ELSE
      SET v_batch = LEAST(GREATEST(COALESCE(CAST(mk_setting('tg_remind_batch') AS UNSIGNED), 100), 1), 500);
      SET v_window = LEAST(GREATEST(COALESCE(CAST(mk_setting('tg_remind_window') AS UNSIGNED), 3), 1), 12);
      IF JSON_LENGTH(JSON_EXTRACT(v_req, '$.only')) = 2 THEN
        SET v_lo = CAST(mk_jstr(v_req, '$.only[0]') AS UNSIGNED), v_hi = CAST(mk_jstr(v_req, '$.only[1]') AS UNSIGNED);
      END IF;
      DROP TEMPORARY TABLE IF EXISTS mk_tmp_due;
      CREATE TEMPORARY TABLE mk_tmp_due (tg_id BIGINT UNSIGNED PRIMARY KEY, uid BIGINT UNSIGNED, d DATE, played TINYINT);
      START TRANSACTION;
      -- местное время игрока в окне [hour, hour + window), сегодня ещё не напоминали
      INSERT INTO mk_tmp_due (tg_id, uid, d, played)
      SELECT x.tg_id, x.uid, x.d, EXISTS (SELECT 1 FROM draws dr WHERE dr.user_id = x.uid AND dr.day = x.d)
        FROM (SELECT r.tg_id, u.id AS uid, r.last_day, r.hour,
                     CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', u.tz) AS lt,
                     DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', u.tz)) AS d
                FROM tg_reminders r JOIN users u ON u.tg_id = r.tg_id
               WHERE r.enabled = 1 AND r.blocked_at IS NULL AND u.status = 'active'
                 AND (v_lo IS NULL OR r.tg_id BETWEEN v_lo AND v_hi)) x
       WHERE x.lt IS NOT NULL AND HOUR(x.lt) >= x.hour AND HOUR(x.lt) < x.hour + v_window
         AND (x.last_day IS NULL OR x.last_day < x.d)
       ORDER BY x.tg_id
       LIMIT v_batch;   -- опросчик один и тикает по очереди — гонок нет
      SET v_n = ROW_COUNT();
      UPDATE tg_reminders r JOIN mk_tmp_due t ON t.tg_id = r.tg_id
         SET r.last_day = t.d, r.sent_at = IF(t.played = 1, r.sent_at, UTC_TIMESTAMP(3));
      COMMIT;
      -- серия (сегодня ещё не играл → считается до вчера включительно)
      SET v_due = JSON_ARRAY();
      OPEN cur;
      l: LOOP
        FETCH cur INTO c_tg, c_uid, c_day;
        IF v_done = 1 THEN LEAVE l; END IF;
        CALL mk_streak(c_uid, c_day, v_cnt, v_played);
        SET v_done = 0;   -- mk_streak мог задеть обработчик NOT FOUND
        SET v_due = JSON_ARRAY_APPEND(v_due, '$', JSON_OBJECT('chat', c_tg, 'streak', v_cnt));
      END LOOP;
      CLOSE cur;
      DROP TEMPORARY TABLE IF EXISTS mk_tmp_due;
      SELECT JSON_OBJECT('ok', TRUE, 'due', v_due, 'more', v_n >= v_batch) AS body;
    END IF;

  ELSE
    SELECT JSON_OBJECT('ok', TRUE) AS body;
  END IF;
END
-- ;;
