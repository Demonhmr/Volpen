-- MK — вход через Telegram Mini App (бот @volpen_game_bot): схема, проверка подписи, op tg_login.
-- Применение: tools/dbq.sh sql/007_telegram.sql  (можно повторно). Порядок с нуля: 001 → 004 → 005 → 006 → 007 → 008 → 002 → 003.
--
-- Как Telegram подписывает данные запуска (initData, строка вида query_id=…&user=%7B…%7D&auth_date=…&hash=…):
--   secret_key = HMAC_SHA256(key = "WebAppData", msg = <токен бота>)
--   hash       = hex(HMAC_SHA256(key = secret_key, msg = data_check_string))
--   data_check_string = все поля, кроме hash, «ключ=значение» (значения раскодированы), по алфавиту ключей, через \n.
-- В базе хранится только secrets.tg_webapp_key = HEX(secret_key) — сам токен бота сюда не попадает (грузит tools/tg_secret.sh).
-- Из данных Telegram сохраняем только id (users.tg_id); имя игрок вводит сам (клиент подставляет first_name как подсказку).

DROP PROCEDURE IF EXISTS mk_tmp_migrate_007
-- ;;
CREATE PROCEDURE mk_tmp_migrate_007()
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'tg_id') THEN
    ALTER TABLE users ADD COLUMN tg_id BIGINT UNSIGNED NULL AFTER email, ADD UNIQUE KEY uq_users_tg (tg_id);
  END IF;
END
-- ;;
CALL mk_tmp_migrate_007()
-- ;;
DROP PROCEDURE mk_tmp_migrate_007
-- ;;
INSERT IGNORE INTO settings (k, v, note) VALUES
  ('tg_login',        '1',     '1 = вход через Telegram Mini App включён (нужен ещё secrets.tg_webapp_key)'),
  ('tg_auth_max_age', '86400', 'Сколько секунд после auth_date данные запуска Telegram принимаются для входа')
-- ;;

-- ===================== криптография =====================
DROP FUNCTION IF EXISTS mk_hmac_sha256
-- ;;
-- HMAC-SHA256 по RFC 2104 (в MySQL 8.0 своей функции нет). Блок 64 байта; ключ длиннее — сначала хэшируется.
CREATE FUNCTION mk_hmac_sha256(p_key VARBINARY(1024), p_msg LONGBLOB) RETURNS BINARY(32)
  DETERMINISTIC NO SQL
BEGIN
  DECLARE k BINARY(64);
  IF LENGTH(p_key) > 64 THEN SET p_key = UNHEX(SHA2(p_key, 256)); END IF;
  SET k = RPAD(p_key, 64, UNHEX('00'));
  RETURN UNHEX(SHA2(CONCAT(k ^ REPEAT(UNHEX('5c'), 64),
                           UNHEX(SHA2(CONCAT(k ^ REPEAT(UNHEX('36'), 64), p_msg), 256))), 256));
END
-- ;;
DROP FUNCTION IF EXISTS mk_url_decode
-- ;;
-- Раскодировать %XX (байты UTF-8) и «+» → пробел, как URLSearchParams. Битые последовательности оставляет как есть.
CREATE FUNCTION mk_url_decode(p_s TEXT) RETURNS TEXT CHARSET utf8mb4
  DETERMINISTIC NO SQL
BEGIN
  DECLARE i INT DEFAULT 1;
  DECLARE n INT;
  DECLARE v_out LONGBLOB DEFAULT '';
  DECLARE ch VARCHAR(1) CHARSET utf8mb4;
  IF p_s IS NULL THEN RETURN NULL; END IF;
  SET n = CHAR_LENGTH(p_s);
  WHILE i <= n DO
    SET ch = SUBSTRING(p_s, i, 1);
    IF ch = '%' AND i + 2 <= n AND SUBSTRING(p_s, i + 1, 2) REGEXP '^[0-9A-Fa-f]{2}$' THEN
      SET v_out = CONCAT(v_out, UNHEX(SUBSTRING(p_s, i + 1, 2))), i = i + 3;
    ELSEIF ch = '+' THEN
      SET v_out = CONCAT(v_out, ' '), i = i + 1;
    ELSE
      SET v_out = CONCAT(v_out, CONVERT(ch USING utf8mb4)), i = i + 1;
    END IF;
  END WHILE;
  RETURN CONVERT(v_out USING utf8mb4);
END
-- ;;
DROP PROCEDURE IF EXISTS mk_tg_check
-- ;;
-- Проверить initData. Ошибки: tg_off (нет ключа / выключено), tg_bad (подпись/формат), tg_expired (старше tg_auth_max_age).
-- Возвращает id пользователя Telegram, его first_name (только как подсказку имени) и start_param (код приглашения).
CREATE PROCEDURE mk_tg_check(IN p_init TEXT, OUT p_tg_id BIGINT UNSIGNED, OUT p_first_name VARCHAR(200), OUT p_start VARCHAR(64))
  READS SQL DATA
BEGIN
  DECLARE v_key VARCHAR(255);
  DECLARE v_rest, v_pair, v_k, v_v TEXT;
  DECLARE v_hash VARCHAR(200) DEFAULT NULL;
  DECLARE v_user TEXT DEFAULT NULL;
  DECLARE v_auth VARCHAR(40) DEFAULT NULL;
  DECLARE v_arr JSON DEFAULT JSON_ARRAY();
  DECLARE v_dcs LONGTEXT;
  DECLARE v_age BIGINT;
  DECLARE v_id VARCHAR(40);
  SET p_tg_id = NULL, p_first_name = NULL, p_start = NULL;

  SET v_key = mk_secret('tg_webapp_key');
  IF COALESCE(mk_setting('tg_login'), '0') <> '1' OR v_key IS NULL OR v_key NOT REGEXP '^[0-9a-fA-F]{64}$' THEN
    CALL mk_fail('tg_off');
  END IF;
  IF p_init IS NULL OR p_init = '' OR CHAR_LENGTH(p_init) > 8192 THEN CALL mk_fail('tg_bad'); END IF;

  -- разбор строки запроса
  SET v_rest = p_init;
  WHILE v_rest <> '' DO
    SET v_pair = SUBSTRING_INDEX(v_rest, '&', 1);
    SET v_rest = IF(LOCATE('&', v_rest) > 0, SUBSTRING(v_rest, LOCATE('&', v_rest) + 1), '');
    IF v_pair <> '' THEN
      SET v_k = mk_url_decode(SUBSTRING_INDEX(v_pair, '=', 1));
      SET v_v = IF(LOCATE('=', v_pair) > 0, mk_url_decode(SUBSTRING(v_pair, LOCATE('=', v_pair) + 1)), '');
      IF CHAR_LENGTH(v_k) > 64 OR v_v IS NULL THEN CALL mk_fail('tg_bad'); END IF;
      IF v_k = 'hash' THEN
        SET v_hash = LOWER(v_v);
      ELSE
        IF JSON_CONTAINS(v_arr, JSON_OBJECT('k', v_k)) THEN CALL mk_fail('tg_bad'); END IF;   -- повтор ключа
        SET v_arr = JSON_ARRAY_APPEND(v_arr, '$', JSON_OBJECT('k', v_k, 'v', v_v));
        IF v_k = 'user' THEN SET v_user = v_v; END IF;
        IF v_k = 'auth_date' THEN SET v_auth = v_v; END IF;
        IF v_k = 'start_param' THEN SET p_start = LEFT(v_v, 64); END IF;
      END IF;
    END IF;
  END WHILE;
  IF v_hash IS NULL OR v_hash NOT REGEXP '^[0-9a-f]{64}$' OR v_user IS NULL OR v_auth IS NULL THEN CALL mk_fail('tg_bad'); END IF;

  -- строка для проверки: по алфавиту ключей (побайтно), через перевод строки
  SET SESSION group_concat_max_len = 1048576;
  SELECT GROUP_CONCAT(CONCAT(t.k, '=', t.v) ORDER BY t.k COLLATE utf8mb4_bin SEPARATOR '\n') INTO v_dcs
    FROM JSON_TABLE(v_arr, '$[*]' COLUMNS (k VARCHAR(64) CHARSET utf8mb4 PATH '$.k',
                                           v TEXT CHARSET utf8mb4 PATH '$.v')) t;
  IF LOWER(HEX(mk_hmac_sha256(UNHEX(v_key), CONVERT(v_dcs USING utf8mb4)))) <> v_hash THEN CALL mk_fail('tg_bad'); END IF;

  -- подпись верна — теперь срок и содержимое
  IF v_auth NOT REGEXP '^[0-9]{1,12}$' THEN CALL mk_fail('tg_bad'); END IF;
  SET v_age = CAST(UNIX_TIMESTAMP() AS SIGNED) - CAST(v_auth AS SIGNED);
  IF v_age < -300 THEN CALL mk_fail('tg_bad'); END IF;
  IF v_age > CAST(COALESCE(mk_setting('tg_auth_max_age'), '86400') AS UNSIGNED) THEN CALL mk_fail('tg_expired'); END IF;
  IF NOT JSON_VALID(v_user) THEN CALL mk_fail('tg_bad'); END IF;
  SET v_id = JSON_UNQUOTE(JSON_EXTRACT(v_user, '$.id'));
  IF v_id IS NULL OR v_id NOT REGEXP '^[1-9][0-9]{0,18}$' THEN CALL mk_fail('tg_bad'); END IF;
  SET p_tg_id = CAST(v_id AS UNSIGNED);
  SET p_first_name = LEFT(mk_jstr(CAST(v_user AS JSON), '$.first_name'), 200);
END
-- ;;

-- ===================== op tg_login =====================
DROP PROCEDURE IF EXISTS mk_op_tg_login
-- ;;
-- Вход/регистрация из Telegram: {init_data, name?, agree?, tz?, ref?, consent_version?}.
-- Знакомый игрок (tg_id уже есть) входит молча, без согласий и имени — так клиент восстанавливает сессию.
-- Новый: без agree=true → no_consent (клиент показывает экран согласий с полем имени, подсказка — first_name из Telegram).
-- Код приглашения: args.ref или start_param из подписанных данных (ссылка t.me/<бот>/play?startapp=КОД).
CREATE PROCEDURE mk_op_tg_login(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_tg BIGINT UNSIGNED;
  DECLARE v_first VARCHAR(200);
  DECLARE v_start VARCHAR(64);
  DECLARE v_name VARCHAR(200);
  DECLARE v_tz VARCHAR(64);
  DECLARE v_ref VARCHAR(12);
  DECLARE v_ip VARCHAR(45);
  DECLARE v_ua VARCHAR(255);
  DECLARE v_consent VARCHAR(20);
  DECLARE v_agree TINYINT;
  DECLARE v_uid, v_inviter BIGINT UNSIGNED DEFAULT NULL;
  DECLARE v_status, v_inviter_tz VARCHAR(64);
  DECLARE v_new, v_welcomed TINYINT DEFAULT 0;
  DECLARE v_bonus INT;
  DECLARE v_token CHAR(64);
  DECLARE v_me JSON;
  DECLARE v_rc CHAR(6);
  DECLARE v_nf TINYINT DEFAULT 0;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_nf = 1;

  CALL mk_tg_check(mk_jstr(p_req, '$.args.init_data'), v_tg, v_first, v_start);

  SET v_agree = COALESCE(JSON_EXTRACT(p_req, '$.args.agree') = CAST('true' AS JSON), FALSE);
  SET v_tz = mk_valid_tz(mk_jstr(p_req, '$.args.tz'));
  SET v_ref = LEFT(UPPER(REGEXP_REPLACE(COALESCE(NULLIF(mk_jstr(p_req, '$.args.ref'), ''), v_start, ''), '[^A-Za-z0-9]', '')), 12);
  SET v_consent = LEFT(COALESCE(mk_jstr(p_req, '$.args.consent_version'), 'v1'), 20);
  SET v_ip = LEFT(mk_jstr(p_req, '$.ip'), 45);
  SET v_ua = LEFT(mk_jstr(p_req, '$.ua'), 255);

  START TRANSACTION;
  SELECT id, status INTO v_uid, v_status FROM users WHERE tg_id = v_tg FOR UPDATE;
  IF v_nf = 1 THEN
    -- новый игрок: нужны согласия и имя
    SET v_nf = 0;
    IF NOT v_agree THEN CALL mk_fail('no_consent'); END IF;
    SET v_name = LEFT(TRIM(REGEXP_REPLACE(COALESCE(mk_jstr(p_req, '$.args.name'), ''), '[[:cntrl:]]', '')), 200);
    IF CHAR_LENGTH(v_name) < 2 OR CHAR_LENGTH(v_name) > 60 THEN CALL mk_fail('bad_name'); END IF;
    SET v_new = 1;
    IF CHAR_LENGTH(v_ref) = 6 THEN
      SELECT id, tz INTO v_inviter, v_inviter_tz FROM users WHERE ref_code = v_ref AND status = 'active' FOR UPDATE;
      IF v_nf = 1 THEN SET v_inviter = NULL, v_nf = 0; END IF;
    END IF;
    REPEAT SET v_rc = mk_rand_code(); UNTIL NOT EXISTS (SELECT 1 FROM users WHERE ref_code = v_rc) END REPEAT;
    INSERT INTO users (tg_id, name, tz, ref_code, invited_by, consent_version, consent_at, created_at, last_seen_at)
    VALUES (v_tg, v_name, v_tz, v_rc, v_inviter, v_consent, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3));
    SET v_uid = LAST_INSERT_ID();
    IF v_inviter IS NOT NULL THEN
      SET v_bonus = CAST(mk_setting('bonus_attempts') AS UNSIGNED);
      INSERT INTO referrals (invitee_id, inviter_id) VALUES (v_uid, v_inviter);
      INSERT INTO attempt_days (user_id, day, bonus, bonus_reason) VALUES (v_uid, mk_local_day(v_tz), v_bonus, 'welcome');
      SET v_welcomed = 1;
      INSERT INTO attempt_days (user_id, day, bonus, bonus_reason) VALUES (v_inviter, mk_local_day(v_inviter_tz), v_bonus, 'invite')
        ON DUPLICATE KEY UPDATE bonus_reason = IF(bonus = 0, 'invite', bonus_reason), bonus = IF(bonus = 0, v_bonus, bonus);
      IF ROW_COUNT() IN (1, 2) THEN UPDATE referrals SET rewarded_at = UTC_TIMESTAMP(3) WHERE invitee_id = v_uid; END IF;
    END IF;
  ELSE
    IF v_status <> 'active' THEN CALL mk_fail('blocked'); END IF;
    UPDATE users SET last_seen_at = UTC_TIMESTAMP(3) WHERE id = v_uid;
    IF v_agree THEN   -- согласия подтверждены заново (новая редакция документов)
      UPDATE users SET consent_version = v_consent, consent_at = UTC_TIMESTAMP(3) WHERE id = v_uid;
    END IF;
    UPDATE users SET tz = v_tz, tz_changed_at = UTC_TIMESTAMP(3)
     WHERE id = v_uid AND tz <> v_tz AND (tz_changed_at IS NULL OR tz_changed_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY);
  END IF;
  SET v_token = LOWER(HEX(RANDOM_BYTES(32)));
  INSERT INTO sessions (token_hash, user_id, user_agent, ip, expires_at)
  VALUES (UNHEX(SHA2(v_token, 256)), v_uid, v_ua, v_ip,
          UTC_TIMESTAMP(3) + INTERVAL CAST(mk_setting('session_days') AS UNSIGNED) DAY);
  COMMIT;

  CALL mk_me(v_uid, v_me);
  SET p_resp = JSON_OBJECT('token', v_token, 'new_user', v_new = 1, 'welcomed', v_welcomed = 1, 'me', v_me);
END
-- ;;

-- ===================== привязка почты / аккаунта сайта (этап 4) =====================
DROP PROCEDURE IF EXISTS mk_user_merge
-- ;;
-- Перенести аккаунт p_from (из Telegram) в p_into (с сайта). Вызывается внутри транзакции, обе строки users уже заблокированы.
-- Главный — p_into: его почта, имя, кошелёк, подписка, платежи. Из p_from переносятся дневник, попытки по дням
-- (использованные складываются, подарки — большее), колода текущего цикла, приглашения, серия, анкета 18+ (если у p_into нет).
-- Деньги не переносим: если у p_from есть платежи, проводки, подписка или ненулевой кошелёк — merge_paid (только через поддержку).
CREATE PROCEDURE mk_user_merge(IN p_from BIGINT UNSIGNED, IN p_into BIGINT UNSIGNED)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_tg BIGINT UNSIGNED;
  DECLARE v_inv BIGINT UNSIGNED DEFAULT NULL;
  DECLARE CONTINUE HANDLER FOR NOT FOUND BEGIN END;
  IF p_from = p_into THEN CALL mk_fail('bad_request'); END IF;
  IF EXISTS (SELECT 1 FROM payments WHERE user_id = p_from) OR EXISTS (SELECT 1 FROM ledger_tx WHERE user_id = p_from)
     OR EXISTS (SELECT 1 FROM subscriptions WHERE user_id = p_from)
     OR EXISTS (SELECT 1 FROM accounts WHERE user_id = p_from AND balance <> 0) THEN
    CALL mk_fail('merge_paid');
  END IF;

  -- дневник
  UPDATE draws SET user_id = p_into WHERE user_id = p_from;
  -- попытки по дням (bonus_reason раньше bonus: в ON DUPLICATE поля меняются по порядку)
  INSERT INTO attempt_days (user_id, day, used, extra, bonus, bonus_reason)
    SELECT p_into, f.day, f.used, f.extra, f.bonus, f.bonus_reason FROM attempt_days f WHERE f.user_id = p_from
  ON DUPLICATE KEY UPDATE
    bonus_reason = IF(VALUES(bonus) > attempt_days.bonus, VALUES(bonus_reason), attempt_days.bonus_reason),
    bonus = GREATEST(attempt_days.bonus, VALUES(bonus)),
    extra = GREATEST(attempt_days.extra, VALUES(extra)),
    used  = LEAST(255, attempt_days.used + VALUES(used));
  DELETE FROM attempt_days WHERE user_id = p_from;
  -- колода текущего цикла
  INSERT IGNORE INTO deck_state (user_id, card_id, seen_at) SELECT p_into, card_id, seen_at FROM deck_state WHERE user_id = p_from;
  DELETE FROM deck_state WHERE user_id = p_from;

  -- кто пригласил p_from: переходит к p_into, если у того пригласившего ещё нет (и это не он сам)
  SELECT inviter_id INTO v_inv FROM referrals WHERE invitee_id = p_from;
  IF v_inv IS NOT NULL AND v_inv <> p_into AND NOT EXISTS (SELECT 1 FROM referrals WHERE invitee_id = p_into) THEN
    UPDATE referrals SET invitee_id = p_into WHERE invitee_id = p_from;
    UPDATE users SET invited_by = v_inv WHERE id = p_into;
  ELSE
    DELETE FROM referrals WHERE invitee_id = p_from;
  END IF;
  -- кого пригласил p_from: теперь приглашённые p_into (сам p_into себе не друг)
  DELETE FROM referrals WHERE inviter_id = p_from AND invitee_id = p_into;
  UPDATE referrals SET inviter_id = p_into WHERE inviter_id = p_from;
  UPDATE users SET invited_by = NULL WHERE id = p_into AND invited_by = p_from;
  UPDATE users SET invited_by = p_into WHERE invited_by = p_from;

  -- серия, обучение, анкета 18+
  UPDATE users i JOIN users f ON f.id = p_from
     SET i.best_streak  = GREATEST(i.best_streak, f.best_streak),
         i.onboarded_at = COALESCE(i.onboarded_at, f.onboarded_at),
         i.birth_date   = IF(i.adult_at IS NULL, f.birth_date, i.birth_date),
         i.gender       = IF(i.adult_at IS NULL, f.gender, i.gender),
         i.country      = IF(i.adult_at IS NULL, f.country, i.country),
         i.adult_at     = COALESCE(i.adult_at, f.adult_at)
   WHERE i.id = p_into;

  -- Telegram переезжает к p_into, p_from стираем
  SET v_tg = (SELECT tg_id FROM users WHERE id = p_from);
  DELETE FROM sessions WHERE user_id = p_from;
  DELETE FROM accounts WHERE user_id = p_from;
  UPDATE audit_log SET user_id = p_into WHERE user_id = p_from;
  UPDATE users SET tg_id = NULL WHERE id = p_from;
  UPDATE users SET tg_id = v_tg WHERE id = p_into;
  DELETE FROM users WHERE id = p_from;
  INSERT INTO audit_log (actor, action, user_id, reason, data)
  VALUES ('user', 'user_merge', p_into, 'Аккаунт из Telegram объединён с аккаунтом сайта', JSON_OBJECT('from', p_from));
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_tg_link
-- ;;
-- Привязка почты в Telegram: {init_data, email, code, tz?}. Код — из письма (клиент сначала вызывает send_code).
-- T — аккаунт с этим Telegram, S — аккаунт с этой почтой:
--   T есть, S нет     → почта записывается в T ('attached'): теперь можно входить и на сайте;
--   S есть, T нет     → Telegram привязывается к S ('linked'): «уже играю на сайте» с экрана входа;
--   оба есть, разные  → T переносится в S (mk_user_merge, 'merged');  S = T → 'same';
--   нет ни того, ни другого → no_account. У S уже другой Telegram → tg_other.
-- Согласие (agree=true, consent_version): для 'linked' обязательно (к аккаунту сайта добавляется Telegram ID —
-- новый вид данных по редакции v5), иначе no_consent; если передано — записывается в оставшийся аккаунт.
-- При 'merged' без agree оставшийся аккаунт получает более свежее согласие из двух (обычно — данное в Telegram).
-- Ответ: {token, result, me} — новый токен аккаунта, который остался.
CREATE PROCEDURE mk_op_tg_link(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_tg BIGINT UNSIGNED;
  DECLARE v_first VARCHAR(200);
  DECLARE v_start VARCHAR(64);
  DECLARE v_email VARCHAR(254);
  DECLARE v_code VARCHAR(20);
  DECLARE v_ip VARCHAR(45);
  DECLARE v_ua VARCHAR(255);
  DECLARE v_t, v_s, v_uid, v_s_tg BIGINT UNSIGNED DEFAULT NULL;
  DECLARE v_t_status, v_s_status VARCHAR(10);
  DECLARE v_result VARCHAR(10);
  DECLARE v_agree TINYINT;
  DECLARE v_consent, v_t_consent VARCHAR(20);
  DECLARE v_t_consent_at DATETIME(3);
  DECLARE v_token CHAR(64);
  DECLARE v_me JSON;
  DECLARE CONTINUE HANDLER FOR NOT FOUND BEGIN END;

  CALL mk_tg_check(mk_jstr(p_req, '$.args.init_data'), v_tg, v_first, v_start);
  SET v_email = mk_norm_email(mk_jstr(p_req, '$.args.email'));
  IF v_email IS NULL THEN CALL mk_fail('bad_email'); END IF;
  SET v_code = LEFT(REGEXP_REPLACE(COALESCE(mk_jstr(p_req, '$.args.code'), ''), '[^0-9]', ''), 20);
  SET v_ip = LEFT(mk_jstr(p_req, '$.ip'), 45);
  SET v_ua = LEFT(mk_jstr(p_req, '$.ua'), 255);
  SET v_agree = COALESCE(JSON_EXTRACT(p_req, '$.args.agree') = CAST('true' AS JSON), FALSE);
  SET v_consent = LEFT(COALESCE(mk_jstr(p_req, '$.args.consent_version'), 'v1'), 20);

  -- код из письма — как при входе (те же лимиты и журнал попыток)
  IF (SELECT COUNT(*) FROM login_attempts WHERE ok = 0 AND email = v_email AND created_at > UTC_TIMESTAMP(3) - INTERVAL 15 MINUTE) >= 5
     OR (v_ip IS NOT NULL AND (SELECT COUNT(*) FROM login_attempts WHERE ip = v_ip AND ok = 0
        AND created_at > UTC_TIMESTAMP(3) - INTERVAL 15 MINUTE) >= 30) THEN
    CALL mk_fail('rate');
  END IF;
  IF v_code = '' OR NOT EXISTS (SELECT 1 FROM login_codes WHERE email = v_email AND used_at IS NULL
                                   AND expires_at > UTC_TIMESTAMP(3) AND code_hash = mk_code_hash(v_email, v_code)) THEN
    INSERT INTO login_attempts (email, ip, ok) VALUES (v_email, v_ip, 0);
    CALL mk_fail(IF(NOT EXISTS (SELECT 1 FROM login_codes WHERE email = v_email AND used_at IS NULL
                      AND expires_at > UTC_TIMESTAMP(3)), 'code_expired', 'bad_code'));
  END IF;

  START TRANSACTION;
  SELECT id, status, consent_version, consent_at INTO v_t, v_t_status, v_t_consent, v_t_consent_at FROM users WHERE tg_id = v_tg FOR UPDATE;
  SELECT id, status, tg_id INTO v_s, v_s_status, v_s_tg FROM users WHERE email = v_email FOR UPDATE;
  IF v_t IS NULL AND v_s IS NULL THEN CALL mk_fail('no_account'); END IF;
  IF v_t_status = 'blocked' OR v_s_status = 'blocked' THEN CALL mk_fail('blocked'); END IF;

  IF v_s IS NULL THEN
    UPDATE users SET email = v_email, last_seen_at = UTC_TIMESTAMP(3) WHERE id = v_t;
    SET v_uid = v_t, v_result = 'attached';
  ELSEIF v_t IS NULL THEN
    IF v_s_tg IS NOT NULL THEN CALL mk_fail('tg_other'); END IF;
    IF NOT v_agree THEN CALL mk_fail('no_consent'); END IF;
    UPDATE users SET tg_id = v_tg, last_seen_at = UTC_TIMESTAMP(3) WHERE id = v_s;
    SET v_uid = v_s, v_result = 'linked';
  ELSEIF v_t = v_s THEN
    SET v_uid = v_s, v_result = 'same';
  ELSE
    IF v_s_tg IS NOT NULL THEN CALL mk_fail('tg_other'); END IF;
    CALL mk_user_merge(v_t, v_s);
    UPDATE users SET last_seen_at = UTC_TIMESTAMP(3) WHERE id = v_s;
    IF NOT v_agree AND v_t_consent_at IS NOT NULL THEN   -- согласие, данное в Telegram, свежее — оно и остаётся
      UPDATE users SET consent_version = v_t_consent, consent_at = v_t_consent_at
       WHERE id = v_s AND (consent_at IS NULL OR consent_at < v_t_consent_at);
    END IF;
    SET v_uid = v_s, v_result = 'merged';
  END IF;
  IF v_agree THEN
    UPDATE users SET consent_version = v_consent, consent_at = UTC_TIMESTAMP(3) WHERE id = v_uid;
  END IF;
  INSERT INTO login_attempts (email, ip, ok) VALUES (v_email, v_ip, 1);
  UPDATE login_codes SET used_at = UTC_TIMESTAMP(3) WHERE email = v_email AND used_at IS NULL;
  SET v_token = LOWER(HEX(RANDOM_BYTES(32)));
  INSERT INTO sessions (token_hash, user_id, user_agent, ip, expires_at)
  VALUES (UNHEX(SHA2(v_token, 256)), v_uid, v_ua, v_ip,
          UTC_TIMESTAMP(3) + INTERVAL CAST(mk_setting('session_days') AS UNSIGNED) DAY);
  COMMIT;

  CALL mk_me(v_uid, v_me);
  SET p_resp = JSON_OBJECT('token', v_token, 'result', v_result, 'me', v_me);
END
