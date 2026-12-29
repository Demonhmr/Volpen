-- 010: счётчик воронки (20.11.2026).
-- Метрика видит только тех, кто принял cookies (~1/4), а гость к серверу не обращается — поэтому свой счётчик.
-- Только дневные суммы: (день по Москве, событие, платформа) → число. Ни пользователя, ни IP, ни устройства не храним,
-- запрос идёт без токена. Повторы гасит сам клиент: каждое событие уходит не чаще раза в день с устройства
-- (флажки в localStorage, на сервер не передаются), поэтому n ≈ «сколько устройств дошло до шага».
-- Без авторизации: накрутить можно, но вред ограничен — максимум 10 событий за запрос, только из списка.
-- remind_ask / remind_yes (v1.13): в Telegram после карты показали «Напомнить завтра?» / согласились.
-- Платформа 'test' — для apitest (удаляется после прогона, в отчёт не попадает).

CREATE TABLE IF NOT EXISTS funnel_daily (
  day      DATE        NOT NULL,                          -- день по Москве
  event    VARCHAR(24) NOT NULL,
  platform VARCHAR(8)  NOT NULL,                          -- web | android | tg | test
  n        INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (day, event, platform)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
DROP PROCEDURE IF EXISTS mk_op_track
-- ;;
-- args: {p: 'web'|'android'|'tg', e: ['open', 'guest_card', …]}. Неизвестные события молча пропускаются.
CREATE PROCEDURE mk_op_track(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_p VARCHAR(8);
  DECLARE v_e JSON;
  DECLARE v_day DATE;
  DECLARE v_n INT DEFAULT 0;
  SET v_p = LEFT(mk_jstr(p_req, '$.args.p'), 8);
  IF v_p IS NULL OR v_p NOT IN ('web', 'android', 'tg', 'test') THEN SET v_p = 'web'; END IF;
  SET v_e = JSON_EXTRACT(p_req, '$.args.e');
  IF v_e IS NULL OR JSON_TYPE(v_e) <> 'ARRAY' OR JSON_LENGTH(v_e) = 0 OR JSON_LENGTH(v_e) > 10 THEN CALL mk_fail('bad_request'); END IF;
  SET v_day = DATE(UTC_TIMESTAMP() + INTERVAL 3 HOUR);
  INSERT INTO funnel_daily (day, event, platform, n)
  SELECT v_day, x.ev, v_p, 1
    FROM (SELECT DISTINCT ev FROM JSON_TABLE(v_e, '$[*]' COLUMNS (ev VARCHAR(40) PATH '$')) t) x
   WHERE x.ev IN ('open', 'open_new', 'ref_open', 'guest_card', 'guest_save', 'code_sent',
                  'signup', 'signup_guest', 'login', 'card', 'remind_ask', 'remind_yes')
  ON DUPLICATE KEY UPDATE n = n + 1;
  SET v_n = ROW_COUNT();
  SET p_resp = JSON_OBJECT('counted', v_n > 0);
END
-- ;;
