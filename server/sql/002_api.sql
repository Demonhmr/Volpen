-- MK — хранимые процедуры API: вход, игра, дневник; деньги — в 005_billing_api.sql.
-- Точка входа одна: CALL mk_api(<base64 JSON>) → одна строка (status, body).
--   Запрос: {"op":"draw","token":"…","ip":"…","ua":"…","args":{…}}
--   Ответ:  body = {"ok":true,"data":{…}} | {"ok":false,"error":{"code":"…","message":"…"}}
-- Почему base64: узел MySQL в n8n режет параметры по запятым, а в base64 их нет.
-- Бизнес-ошибки: SIGNAL SQLSTATE '45000' с кодом в MESSAGE_TEXT; тексты для людей — в mk_api.
-- Время: только UTC_TIMESTAMP(3); перевод в миллисекунды — mk_ms (не зависит от time_zone сессии).
-- Файл можно применять повторно (DROP … IF EXISTS).

DROP FUNCTION IF EXISTS mk_setting
-- ;;
CREATE FUNCTION mk_setting(p_k VARCHAR(64)) RETURNS VARCHAR(255)
  READS SQL DATA
  RETURN (SELECT v FROM settings WHERE k = p_k)
-- ;;
DROP FUNCTION IF EXISTS mk_ms
-- ;;
CREATE FUNCTION mk_ms(p_dt DATETIME(3)) RETURNS BIGINT
  DETERMINISTIC NO SQL
  RETURN IF(p_dt IS NULL, NULL, TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00.000', p_dt) DIV 1000)
-- ;;
DROP FUNCTION IF EXISTS mk_from_ms
-- ;;
CREATE FUNCTION mk_from_ms(p_ms BIGINT) RETURNS DATETIME(3)
  DETERMINISTIC NO SQL
  RETURN IF(p_ms IS NULL, NULL, TIMESTAMP('1970-01-01 00:00:00.000') + INTERVAL (p_ms * 1000) MICROSECOND)
-- ;;
DROP FUNCTION IF EXISTS mk_valid_tz
-- ;;
CREATE FUNCTION mk_valid_tz(p_tz VARCHAR(2000)) RETURNS VARCHAR(64)
  READS SQL DATA
  RETURN IF(p_tz IS NOT NULL AND CHAR_LENGTH(p_tz) <= 64 AND CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', p_tz) IS NOT NULL,
            p_tz, mk_setting('default_tz'))
-- ;;
DROP FUNCTION IF EXISTS mk_local_day
-- ;;
CREATE FUNCTION mk_local_day(p_tz VARCHAR(64)) RETURNS DATE
  NOT DETERMINISTIC NO SQL
  RETURN COALESCE(DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', p_tz)),
                  DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', 'Europe/Moscow')))
-- ;;
DROP FUNCTION IF EXISTS mk_jstr
-- ;;
-- Строка из JSON по пути; NULL, если ключа нет или там null
CREATE FUNCTION mk_jstr(p_j JSON, p_path VARCHAR(100)) RETURNS VARCHAR(2000)
  DETERMINISTIC NO SQL
  RETURN IF(JSON_EXTRACT(p_j, p_path) IS NULL OR JSON_TYPE(JSON_EXTRACT(p_j, p_path)) = 'NULL', NULL,
            LEFT(JSON_UNQUOTE(JSON_EXTRACT(p_j, p_path)), 2000))
-- ;;
DROP FUNCTION IF EXISTS mk_rand_code
-- ;;
-- Код из 6 символов без похожих букв/цифр (32 символа → без перекоса: 256 % 32 = 0)
CREATE FUNCTION mk_rand_code() RETURNS CHAR(6)
  NOT DETERMINISTIC NO SQL
BEGIN
  DECLARE v_abc CHAR(32) DEFAULT 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  DECLARE v_out VARCHAR(6) DEFAULT '';
  WHILE CHAR_LENGTH(v_out) < 6 DO
    SET v_out = CONCAT(v_out, SUBSTRING(v_abc, 1 + (ORD(RANDOM_BYTES(1)) % 32), 1));
  END WHILE;
  RETURN v_out;
END
-- ;;
DROP PROCEDURE IF EXISTS mk_fail
-- ;;
CREATE PROCEDURE mk_fail(IN p_code VARCHAR(64))
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = p_code
-- ;;

-- ===================== сессия =====================
DROP PROCEDURE IF EXISTS mk_auth
-- ;;
CREATE PROCEDURE mk_auth(IN p_token VARCHAR(2000), OUT p_uid BIGINT UNSIGNED)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_sid BIGINT UNSIGNED DEFAULT NULL;
  DECLARE v_seen DATETIME(3);
  DECLARE v_status VARCHAR(10);
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_sid = NULL;
  SET p_uid = NULL;
  IF p_token IS NULL OR p_token NOT REGEXP '^[0-9a-f]{64}$' THEN CALL mk_fail('auth'); END IF;
  SELECT s.id, s.user_id, s.last_seen_at, u.status INTO v_sid, p_uid, v_seen, v_status
    FROM sessions s JOIN users u ON u.id = s.user_id
   WHERE s.token_hash = UNHEX(SHA2(p_token, 256)) AND s.revoked_at IS NULL AND s.expires_at > UTC_TIMESTAMP(3);
  IF v_sid IS NULL THEN CALL mk_fail('auth'); END IF;
  IF v_status <> 'active' THEN CALL mk_fail('blocked'); END IF;
  -- продлеваем не чаще раза в 10 минут, чтобы не писать в БД на каждый запрос
  IF v_seen < UTC_TIMESTAMP(3) - INTERVAL 10 MINUTE THEN
    UPDATE sessions SET last_seen_at = UTC_TIMESTAMP(3),
           expires_at = UTC_TIMESTAMP(3) + INTERVAL CAST(mk_setting('session_days') AS UNSIGNED) DAY
     WHERE id = v_sid;
    UPDATE users SET last_seen_at = UTC_TIMESTAMP(3) WHERE id = p_uid;
  END IF;
END
-- ;;

-- ===================== расчёты =====================
DROP PROCEDURE IF EXISTS mk_streak
-- ;;
-- Серия: подряд идущие дни с картой, заканчивая сегодня (или вчера, если сегодня ещё не играл).
-- Удалённые из дневника записи считаются — день-то был.
CREATE PROCEDURE mk_streak(IN p_uid BIGINT UNSIGNED, IN p_today DATE, OUT p_count INT, OUT p_played TINYINT)
  READS SQL DATA
BEGIN
  DECLARE d DATE;
  SET p_played = EXISTS (SELECT 1 FROM draws WHERE user_id = p_uid AND day = p_today);
  SET d = IF(p_played, p_today, p_today - INTERVAL 1 DAY);
  SET p_count = 0;
  WHILE p_count < 2000 AND EXISTS (SELECT 1 FROM draws WHERE user_id = p_uid AND day = d) DO
    SET p_count = p_count + 1;
    SET d = d - INTERVAL 1 DAY;
  END WHILE;
END
-- ;;
DROP PROCEDURE IF EXISTS mk_attempts
-- ;;
CREATE PROCEDURE mk_attempts(IN p_uid BIGINT UNSIGNED, IN p_today DATE, OUT p_json JSON)
  READS SQL DATA
BEGIN
  DECLARE v_used, v_extra, v_bonus INT DEFAULT 0;
  DECLARE v_reason VARCHAR(10) DEFAULT NULL;
  DECLARE v_base INT;
  DECLARE CONTINUE HANDLER FOR NOT FOUND BEGIN END;
  SET v_base = mk_daily_base(p_uid);   -- 3, у подписчика — из прав подписки (6)
  SELECT used, extra, bonus, bonus_reason INTO v_used, v_extra, v_bonus, v_reason
    FROM attempt_days WHERE user_id = p_uid AND day = p_today;
  SET p_json = JSON_OBJECT(
    'day', DATE_FORMAT(p_today, '%Y-%m-%d'),
    'base', v_base, 'extra', v_extra, 'bonus', v_bonus, 'bonus_reason', v_reason,
    'total', v_base + v_extra + v_bonus, 'used', v_used,
    'left', GREATEST(0, v_base + v_extra + v_bonus - v_used),
    'extra_bought', v_extra > 0, 'can_buy_extra', v_extra = 0,
    'extra_size', CAST(mk_setting('extra_attempts') AS UNSIGNED),
    'sub', v_base > CAST(mk_setting('base_attempts') AS UNSIGNED),
    'test_purchases', mk_setting('test_purchases') = '1');
END
-- ;;
DROP PROCEDURE IF EXISTS mk_me
-- ;;
CREATE PROCEDURE mk_me(IN p_uid BIGINT UNSIGNED, OUT p_json JSON)
  READS SQL DATA
BEGIN
  DECLARE v_tz VARCHAR(64);
  DECLARE v_today DATE;
  DECLARE v_att JSON;
  DECLARE v_cnt INT;
  DECLARE v_played TINYINT;
  DECLARE v_best INT;
  DECLARE v_shop JSON;
  SELECT tz, best_streak INTO v_tz, v_best FROM users WHERE id = p_uid;
  SET v_today = mk_local_day(v_tz);
  CALL mk_attempts(p_uid, v_today, v_att);
  CALL mk_streak(p_uid, v_today, v_cnt, v_played);
  CALL mk_shop_json(p_uid, v_shop);
  SELECT JSON_OBJECT(
      'user', JSON_OBJECT('id', u.id, 'name', u.name, 'email', u.email, 'phone', u.phone, 'tg', u.tg_id IS NOT NULL, 'ref_code', u.ref_code,
                          'tz', u.tz, 'since', mk_ms(u.created_at), 'invited', u.invited_by IS NOT NULL),
      'today', DATE_FORMAT(v_today, '%Y-%m-%d'),
      'attempts', v_att,
      'streak', JSON_OBJECT('count', v_cnt, 'best', GREATEST(v_best, v_cnt), 'played_today', v_played = 1,
                            'at_risk', v_played = 0 AND v_cnt > 0),
      'profile', IF(u.adult_at IS NULL, NULL,
                    JSON_OBJECT('birth', DATE_FORMAT(u.birth_date, '%Y-%m-%d'), 'gender', u.gender,
                                'country', u.country, 'adult', TRUE, 'at', mk_ms(u.adult_at))),
      'onboarded', u.onboarded_at IS NOT NULL,
      -- напоминание от бота (008_tg_remind.sql): только у аккаунта с Telegram; null — ещё не настраивали
      'remind', IF(u.tg_id IS NULL, NULL,
                   (SELECT JSON_OBJECT('on', r.enabled = 1, 'hour', r.hour, 'blocked', r.blocked_at IS NOT NULL)
                      FROM tg_reminders r WHERE r.tg_id = u.tg_id)),
      'wallet', JSON_OBJECT('balance', JSON_EXTRACT(v_shop, '$.balance')),
      'subscription', JSON_EXTRACT(v_shop, '$.subscription'),
      'products', JSON_EXTRACT(v_shop, '$.products'),
      'payments', JSON_EXTRACT(v_shop, '$.payments'),
      'deck_version', mk_setting('deck_version'),
      'server_time', mk_ms(UTC_TIMESTAMP(3)))
    INTO p_json
    FROM users u WHERE u.id = p_uid;
END
-- ;;
DROP PROCEDURE IF EXISTS mk_entry_json
-- ;;
CREATE PROCEDURE mk_entry_json(IN p_draw_id BIGINT UNSIGNED, OUT p_json JSON)
  READS SQL DATA
  SELECT JSON_OBJECT('uid', uid, 'card_id', card_id, 'element_id', element_id, 'element_name', element_name,
                     'image', image, 'text', text, 'detail', detail, 'note', note, 'note_ts', mk_ms(note_at),
                     'source', source, 'day', DATE_FORMAT(day, '%Y-%m-%d'), 'ts', mk_ms(created_at))
    INTO p_json FROM draws WHERE id = p_draw_id
-- ;;

-- ===================== операции =====================
DROP FUNCTION IF EXISTS mk_norm_email
-- ;;
-- Адрес почты в нижнем регистре или NULL, если он не похож на адрес (домены — только латиница/punycode)
CREATE FUNCTION mk_norm_email(p_s VARCHAR(2000)) RETURNS VARCHAR(254)
  DETERMINISTIC NO SQL
BEGIN
  DECLARE v VARCHAR(2000) DEFAULT LOWER(TRIM(COALESCE(p_s, '')));
  IF CHAR_LENGTH(v) > 254 OR NOT REGEXP_LIKE(v, '^[a-z0-9._%+-]{1,64}@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z][a-z0-9-]{1,62}$', 'c')
     OR v LIKE '%..%' THEN
    RETURN NULL;
  END IF;
  RETURN v;
END
-- ;;
DROP FUNCTION IF EXISTS mk_code_hash
-- ;;
CREATE FUNCTION mk_code_hash(p_email VARCHAR(254), p_code VARCHAR(20)) RETURNS BINARY(32)
  DETERMINISTIC NO SQL
  RETURN UNHEX(SHA2(CONCAT(p_email, ':', p_code), 256))
-- ;;
DROP PROCEDURE IF EXISTS mk_op_send_code
-- ;;
-- Код входа на почту. Сам код уходит в n8n через @mk_mail (оттуда — письмом), клиенту не возвращается.
CREATE PROCEDURE mk_op_send_code(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_email VARCHAR(254);
  DECLARE v_ip VARCHAR(45);
  DECLARE v_code CHAR(6);
  DECLARE v_test TINYINT;
  DECLARE v_ttl INT;
  DECLARE v_last DATETIME(3);
  SET v_email = mk_norm_email(mk_jstr(p_req, '$.args.email'));
  IF v_email IS NULL THEN CALL mk_fail('bad_email'); END IF;
  SET v_ip = LEFT(mk_jstr(p_req, '$.ip'), 45);
  SET v_ttl = CAST(COALESCE(mk_setting('code_ttl_min'), '10') AS UNSIGNED);
  -- лимиты: письмо не чаще раза в минуту и не больше 5 в час на адрес, 20 в час с одного IP.
  -- Минутный лимит — только по непогашенным кодам: после входа код погашен, и сразу нужен новый (например, удалить аккаунт).
  SET v_last = (SELECT MAX(created_at) FROM login_codes WHERE email = v_email AND used_at IS NULL);
  IF v_last > UTC_TIMESTAMP(3) - INTERVAL 55 SECOND THEN CALL mk_fail('code_wait'); END IF;
  IF (SELECT COUNT(*) FROM login_codes WHERE email = v_email AND created_at > UTC_TIMESTAMP(3) - INTERVAL 1 HOUR) >= 5
     OR (v_ip IS NOT NULL AND (SELECT COUNT(*) FROM login_codes WHERE ip = v_ip AND created_at > UTC_TIMESTAMP(3) - INTERVAL 1 HOUR) >= 20) THEN
    CALL mk_fail('mail_rate');
  END IF;
  SET v_test = v_email LIKE CONCAT('%@', COALESCE(NULLIF(mk_setting('test_email_domain'), ''), '-'));
  IF v_test THEN
    SET v_code = mk_setting('login_code');
  ELSE
    SET v_code = LPAD(CONV(HEX(RANDOM_BYTES(4)), 16, 10) % 1000000, 6, '0');
  END IF;
  INSERT INTO login_codes (email, code_hash, ip, expires_at)
  VALUES (v_email, mk_code_hash(v_email, v_code), v_ip, UTC_TIMESTAMP(3) + INTERVAL v_ttl MINUTE);
  IF NOT v_test THEN
    SET @mk_mail = JSON_OBJECT('id', LAST_INSERT_ID(), 'to', v_email, 'code', v_code, 'ttl_min', v_ttl);
  END IF;
  SET p_resp = JSON_OBJECT('sent', TRUE, 'email', v_email, 'resend_after', 60, 'ttl_min', v_ttl);
END
-- ;;
DROP PROCEDURE IF EXISTS mk_mail_failed
-- ;;
-- n8n не смог отправить письмо: убираем код, чтобы человек мог сразу запросить новый
CREATE PROCEDURE mk_mail_failed(IN p_id BIGINT UNSIGNED)
  MODIFIES SQL DATA
BEGIN
  DELETE FROM login_codes WHERE id = p_id AND used_at IS NULL;
  INSERT INTO api_errors (op, message) VALUES ('send_code', 'Письмо с кодом не отправлено (ошибка SMTP в n8n)');
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_login
-- ;;
-- Вход/регистрация: {email, code} — код из письма; {phone, code} — старый вход, пока settings.phone_login = 1
CREATE PROCEDURE mk_op_login(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_digits, v_phone VARCHAR(20) DEFAULT NULL;
  DECLARE v_email VARCHAR(254) DEFAULT NULL;
  DECLARE v_name VARCHAR(200);
  DECLARE v_code VARCHAR(20);
  DECLARE v_tz VARCHAR(64);
  DECLARE v_ref VARCHAR(12);
  DECLARE v_ip VARCHAR(45);
  DECLARE v_ua VARCHAR(255);
  DECLARE v_consent VARCHAR(20);
  DECLARE v_uid, v_inviter BIGINT UNSIGNED DEFAULT NULL;
  DECLARE v_status, v_inviter_tz VARCHAR(64);
  DECLARE v_new, v_welcomed, v_ok TINYINT DEFAULT 0;
  DECLARE v_bonus INT;
  DECLARE v_token CHAR(64);
  DECLARE v_me JSON;
  DECLARE v_rc CHAR(6);
  DECLARE v_gcard VARCHAR(40);
  DECLARE v_gsaved TINYINT DEFAULT 0;
  DECLARE v_nf TINYINT DEFAULT 0;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_nf = 1;

  IF mk_jstr(p_req, '$.args.email') IS NOT NULL THEN
    SET v_email = mk_norm_email(mk_jstr(p_req, '$.args.email'));
    IF v_email IS NULL THEN CALL mk_fail('bad_email'); END IF;
  ELSE
    IF COALESCE(mk_setting('phone_login'), '0') <> '1' THEN CALL mk_fail('use_email'); END IF;
    SET v_digits = LEFT(REGEXP_REPLACE(COALESCE(mk_jstr(p_req, '$.args.phone'), ''), '[^0-9]', ''), 20);
    IF CHAR_LENGTH(v_digits) = 11 AND LEFT(v_digits, 1) IN ('7', '8') THEN SET v_digits = SUBSTRING(v_digits, 2); END IF;
    IF CHAR_LENGTH(v_digits) <> 10 THEN CALL mk_fail('bad_phone'); END IF;
    SET v_phone = CONCAT('+7', v_digits);
  END IF;
  SET v_name = LEFT(TRIM(REGEXP_REPLACE(COALESCE(mk_jstr(p_req, '$.args.name'), ''), '[[:cntrl:]]', '')), 200);
  IF CHAR_LENGTH(v_name) < 2 OR CHAR_LENGTH(v_name) > 60 THEN CALL mk_fail('bad_name'); END IF;
  IF COALESCE(JSON_EXTRACT(p_req, '$.args.agree') = CAST('true' AS JSON), FALSE) = FALSE THEN CALL mk_fail('no_consent'); END IF;
  SET v_code = LEFT(REGEXP_REPLACE(COALESCE(mk_jstr(p_req, '$.args.code'), ''), '[^0-9]', ''), 20);
  SET v_tz = mk_valid_tz(mk_jstr(p_req, '$.args.tz'));
  SET v_ref = LEFT(UPPER(REGEXP_REPLACE(COALESCE(mk_jstr(p_req, '$.args.ref'), ''), '[^A-Za-z0-9]', '')), 12);
  SET v_consent = LEFT(COALESCE(mk_jstr(p_req, '$.args.consent_version'), 'v1'), 20);
  SET v_ip = LEFT(mk_jstr(p_req, '$.ip'), 45);
  SET v_ua = LEFT(mk_jstr(p_req, '$.ua'), 255);
  -- гостевая карта, вытянутая до входа (009_guest_card.sql): id карты из открытой колоды
  SET v_gcard = LEFT(REGEXP_REPLACE(COALESCE(mk_jstr(p_req, '$.args.guest_card'), ''), '[^A-Za-z0-9_-]', ''), 40);

  -- защита от перебора: 5 ошибок за 15 минут на адрес (номер), 30 на IP
  IF (SELECT COUNT(*) FROM login_attempts WHERE ok = 0 AND created_at > UTC_TIMESTAMP(3) - INTERVAL 15 MINUTE
         AND (email = v_email OR phone = v_phone)) >= 5
     OR (v_ip IS NOT NULL AND (SELECT COUNT(*) FROM login_attempts WHERE ip = v_ip AND ok = 0
        AND created_at > UTC_TIMESTAMP(3) - INTERVAL 15 MINUTE) >= 30) THEN
    CALL mk_fail('rate');
  END IF;
  IF v_email IS NOT NULL THEN
    -- подходит любой ещё не использованный и не истёкший код (письмо могло прийти позже повторного)
    SET v_ok = v_code <> '' AND EXISTS (SELECT 1 FROM login_codes WHERE email = v_email AND used_at IS NULL
                 AND expires_at > UTC_TIMESTAMP(3) AND code_hash = mk_code_hash(v_email, v_code));
  ELSE
    SET v_ok = v_code = mk_setting('login_code');
  END IF;
  IF NOT v_ok THEN
    INSERT INTO login_attempts (phone, email, ip, ok) VALUES (v_phone, v_email, v_ip, 0);   -- до транзакции: остаётся после ошибки
    CALL mk_fail(IF(v_email IS NOT NULL AND NOT EXISTS (SELECT 1 FROM login_codes WHERE email = v_email AND used_at IS NULL
                      AND expires_at > UTC_TIMESTAMP(3)), 'code_expired', 'bad_code'));
  END IF;
  INSERT INTO login_attempts (phone, email, ip, ok) VALUES (v_phone, v_email, v_ip, 1);
  UPDATE login_codes SET used_at = UTC_TIMESTAMP(3) WHERE email = v_email AND used_at IS NULL;   -- все коды адреса больше не действуют

  START TRANSACTION;
  SET v_nf = 0;
  IF v_email IS NOT NULL THEN
    SELECT id, status INTO v_uid, v_status FROM users WHERE email = v_email FOR UPDATE;
  ELSE
    SELECT id, status INTO v_uid, v_status FROM users WHERE phone = v_phone FOR UPDATE;
  END IF;
  IF v_nf = 1 THEN
    -- новый игрок
    SET v_new = 1, v_nf = 0;
    IF CHAR_LENGTH(v_ref) = 6 THEN
      SELECT id, tz INTO v_inviter, v_inviter_tz FROM users WHERE ref_code = v_ref AND status = 'active' FOR UPDATE;
      IF v_nf = 1 THEN SET v_inviter = NULL; END IF;
    END IF;
    REPEAT SET v_rc = mk_rand_code(); UNTIL NOT EXISTS (SELECT 1 FROM users WHERE ref_code = v_rc) END REPEAT;
    INSERT INTO users (phone, email, name, tz, ref_code, invited_by, consent_version, consent_at, created_at, last_seen_at)
    VALUES (v_phone, v_email, v_name, v_tz, v_rc, v_inviter, v_consent,
            UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3));
    SET v_uid = LAST_INSERT_ID();
    IF v_inviter IS NOT NULL THEN
      SET v_bonus = CAST(mk_setting('bonus_attempts') AS UNSIGNED);
      INSERT INTO referrals (invitee_id, inviter_id) VALUES (v_uid, v_inviter);
      INSERT INTO attempt_days (user_id, day, bonus, bonus_reason) VALUES (v_uid, mk_local_day(v_tz), v_bonus, 'welcome');
      SET v_welcomed = 1;
      -- пригласившему +1 на его сегодня, если сегодня он подарок ещё не получал
      INSERT INTO attempt_days (user_id, day, bonus, bonus_reason) VALUES (v_inviter, mk_local_day(v_inviter_tz), v_bonus, 'invite')
        ON DUPLICATE KEY UPDATE bonus_reason = IF(bonus = 0, 'invite', bonus_reason), bonus = IF(bonus = 0, v_bonus, bonus);
      IF ROW_COUNT() IN (1, 2) THEN UPDATE referrals SET rewarded_at = UTC_TIMESTAMP(3) WHERE invitee_id = v_uid; END IF;
    END IF;
  ELSE
    IF v_status <> 'active' THEN CALL mk_fail('blocked'); END IF;
    UPDATE users SET name = v_name, consent_version = v_consent, consent_at = UTC_TIMESTAMP(3), last_seen_at = UTC_TIMESTAMP(3)
     WHERE id = v_uid;
    -- пояс меняем не чаще раза в сутки
    UPDATE users SET tz = v_tz, tz_changed_at = UTC_TIMESTAMP(3)
     WHERE id = v_uid AND tz <> v_tz AND (tz_changed_at IS NULL OR tz_changed_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY);
  END IF;
  SET v_token = LOWER(HEX(RANDOM_BYTES(32)));
  INSERT INTO sessions (token_hash, user_id, user_agent, ip, expires_at)
  VALUES (UNHEX(SHA2(v_token, 256)), v_uid, v_ua, v_ip,
          UTC_TIMESTAMP(3) + INTERVAL CAST(mk_setting('session_days') AS UNSIGNED) DAY);
  IF v_gcard <> '' THEN CALL mk_claim_card(v_uid, v_gcard, v_gsaved); END IF;   -- первая карта дня = гостевая
  COMMIT;

  CALL mk_me(v_uid, v_me);
  SET p_resp = JSON_OBJECT('token', v_token, 'new_user', v_new = 1, 'welcomed', v_welcomed = 1, 'guest_saved', v_gsaved = 1, 'me', v_me);
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_logout
-- ;;
CREATE PROCEDURE mk_op_logout(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  UPDATE sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE token_hash = UNHEX(SHA2(mk_jstr(p_req, '$.token'), 256));
  SET p_resp = JSON_OBJECT();
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_erase
-- ;;
-- Игрок удаляет аккаунт сам: {code} — свежий код из письма на почту аккаунта (клиент сначала вызывает send_code);
-- аккаунт из Telegram без почты — {init_data}: данные запуска того же пользователя Telegram (007_telegram.sql).
-- Остаток на балансе нужно сначала вернуть (wallet_not_empty). Само удаление — mk_user_erase_uid (003_retention.sql).
CREATE PROCEDURE mk_op_erase(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_email VARCHAR(254);
  DECLARE v_code VARCHAR(20);
  DECLARE v_ip VARCHAR(45);
  DECLARE v_tg, v_tg_check BIGINT UNSIGNED;
  DECLARE v_first VARCHAR(200);
  DECLARE v_start VARCHAR(64);
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  SELECT email, tg_id INTO v_email, v_tg FROM users WHERE id = v_uid;
  IF v_email IS NULL AND v_tg IS NOT NULL THEN
    CALL mk_tg_check(mk_jstr(p_req, '$.args.init_data'), v_tg_check, v_first, v_start);
    IF v_tg_check <> v_tg THEN CALL mk_fail('tg_bad'); END IF;
    IF COALESCE((SELECT balance FROM accounts WHERE user_id = v_uid AND kind = 'wallet'), 0) <> 0 THEN
      CALL mk_fail('wallet_not_empty');
    END IF;
    CALL mk_user_erase_uid(v_uid, 'user', 'Удалил сам в приложении (Telegram)');
    SET p_resp = JSON_OBJECT('erased', TRUE);
  ELSE
  IF v_email IS NULL THEN CALL mk_fail('use_email'); END IF;   -- старый аккаунт без почты — только через поддержку
  SET v_code = LEFT(REGEXP_REPLACE(COALESCE(mk_jstr(p_req, '$.args.code'), ''), '[^0-9]', ''), 20);
  SET v_ip = LEFT(mk_jstr(p_req, '$.ip'), 45);
  IF (SELECT COUNT(*) FROM login_attempts WHERE ok = 0 AND email = v_email
        AND created_at > UTC_TIMESTAMP(3) - INTERVAL 15 MINUTE) >= 5 THEN
    CALL mk_fail('rate');
  END IF;
  IF v_code = '' OR NOT EXISTS (SELECT 1 FROM login_codes WHERE email = v_email AND used_at IS NULL
                                   AND expires_at > UTC_TIMESTAMP(3) AND code_hash = mk_code_hash(v_email, v_code)) THEN
    INSERT INTO login_attempts (email, ip, ok) VALUES (v_email, v_ip, 0);
    CALL mk_fail(IF(NOT EXISTS (SELECT 1 FROM login_codes WHERE email = v_email AND used_at IS NULL
                      AND expires_at > UTC_TIMESTAMP(3)), 'code_expired', 'bad_code'));
  END IF;
  IF COALESCE((SELECT balance FROM accounts WHERE user_id = v_uid AND kind = 'wallet'), 0) <> 0 THEN
    CALL mk_fail('wallet_not_empty');
  END IF;
  CALL mk_user_erase_uid(v_uid, 'user', 'Удалил сам в приложении');
  SET p_resp = JSON_OBJECT('erased', TRUE);
  END IF;
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_me
-- ;;
CREATE PROCEDURE mk_op_me(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_tz VARCHAR(100);
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  -- часовой пояс устройства: меняем не чаще раза в сутки (иначе можно «отматывать» день ради попыток)
  SET v_tz = LEFT(mk_jstr(p_req, '$.args.tz'), 100);
  IF v_tz IS NOT NULL AND mk_valid_tz(v_tz) = v_tz THEN
    UPDATE users SET tz = v_tz, tz_changed_at = UTC_TIMESTAMP(3)
     WHERE id = v_uid AND tz <> v_tz AND (tz_changed_at IS NULL OR tz_changed_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY);
  END IF;
  CALL mk_me(v_uid, p_resp);
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_draw
-- ;;
CREATE PROCEDURE mk_op_draw(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_tz VARCHAR(64);
  DECLARE v_today DATE;
  DECLARE v_used, v_extra, v_bonus, v_base INT DEFAULT 0;
  DECLARE v_card, v_el VARCHAR(40);
  DECLARE v_el_name VARCHAR(40);
  DECLARE v_image VARCHAR(120);
  DECLARE v_text, v_detail VARCHAR(500);
  DECLARE v_source VARCHAR(5);
  DECLARE v_first TINYINT;
  DECLARE v_draw_id BIGINT UNSIGNED;
  DECLARE v_cnt INT;
  DECLARE v_played TINYINT;
  DECLARE v_best INT;
  DECLARE v_entry, v_att JSON;
  DECLARE v_pool, v_off INT UNSIGNED DEFAULT 0;
  DECLARE v_nf TINYINT DEFAULT 0;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_nf = 1;

  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  START TRANSACTION;
  SELECT tz INTO v_tz FROM users WHERE id = v_uid FOR UPDATE;     -- одна карта за раз на игрока
  SET v_today = mk_local_day(v_tz);
  INSERT IGNORE INTO attempt_days (user_id, day) VALUES (v_uid, v_today);
  SELECT used, extra, bonus INTO v_used, v_extra, v_bonus FROM attempt_days WHERE user_id = v_uid AND day = v_today FOR UPDATE;
  SET v_base = mk_daily_base(v_uid);
  IF v_used >= v_base + v_extra + v_bonus THEN CALL mk_fail('no_attempts'); END IF;
  SET v_source = CASE WHEN v_used < v_base THEN 'base' WHEN v_used < v_base + v_extra THEN 'extra' ELSE 'bonus' END;

  -- карта без повторов в цикле колоды; стихии с grant_code — только по праву (позже)
  -- Случайный номер среди оставшихся карт. ORDER BY RAND()/RANDOM_BYTES() не годится:
  -- RANDOM_BYTES в сортировке MySQL считает один раз, и карты шли бы по алфавиту.
  SET v_pool = (SELECT COUNT(*) FROM cards c JOIN elements e ON e.id = c.element_id
                 WHERE c.active = 1 AND e.active = 1 AND e.grant_code IS NULL
                   AND NOT EXISTS (SELECT 1 FROM deck_state d WHERE d.user_id = v_uid AND d.card_id = c.id));
  IF v_pool = 0 THEN
    DELETE FROM deck_state WHERE user_id = v_uid;                 -- колода пройдена — новый цикл
    SET v_pool = (SELECT COUNT(*) FROM cards c JOIN elements e ON e.id = c.element_id
                   WHERE c.active = 1 AND e.active = 1 AND e.grant_code IS NULL);
    IF v_pool = 0 THEN CALL mk_fail('no_cards'); END IF;
  END IF;
  SET v_off = CAST(CONV(HEX(RANDOM_BYTES(4)), 16, 10) AS UNSIGNED) % v_pool;   -- перекос 24/2^32 — пренебрежимо
  SELECT c.id, c.element_id, e.name, e.image, c.text, c.detail INTO v_card, v_el, v_el_name, v_image, v_text, v_detail
    FROM cards c JOIN elements e ON e.id = c.element_id
   WHERE c.active = 1 AND e.active = 1 AND e.grant_code IS NULL
     AND NOT EXISTS (SELECT 1 FROM deck_state d WHERE d.user_id = v_uid AND d.card_id = c.id)
   ORDER BY c.id LIMIT v_off, 1;

  INSERT INTO deck_state (user_id, card_id, seen_at) VALUES (v_uid, v_card, UTC_TIMESTAMP(3));
  UPDATE attempt_days SET used = used + 1 WHERE user_id = v_uid AND day = v_today;
  SET v_first = NOT EXISTS (SELECT 1 FROM draws WHERE user_id = v_uid AND day = v_today);
  INSERT INTO draws (uid, user_id, day, card_id, element_id, element_name, image, text, detail, source, created_at)
  VALUES (LOWER(HEX(RANDOM_BYTES(8))), v_uid, v_today, v_card, v_el, v_el_name, v_image, v_text, v_detail, v_source, UTC_TIMESTAMP(3));
  SET v_draw_id = LAST_INSERT_ID();
  CALL mk_streak(v_uid, v_today, v_cnt, v_played);
  UPDATE users SET best_streak = GREATEST(best_streak, v_cnt) WHERE id = v_uid;
  SELECT best_streak INTO v_best FROM users WHERE id = v_uid;
  COMMIT;

  CALL mk_entry_json(v_draw_id, v_entry);
  CALL mk_attempts(v_uid, v_today, v_att);
  SET p_resp = JSON_OBJECT('entry', v_entry, 'attempts', v_att, 'first_today', v_first = 1,
                           'milestone', v_first = 1 AND v_cnt IN (3, 7, 14, 21, 30, 50, 100),
                           'streak', JSON_OBJECT('count', v_cnt, 'best', v_best, 'played_today', TRUE, 'at_risk', FALSE));
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_diary
-- ;;
-- Дневник страницами: args.before (мс, не включая), args.limit (по умолчанию 30, максимум 100)
CREATE PROCEDURE mk_op_diary(IN p_req JSON, OUT p_resp JSON)
  READS SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_before DATETIME(3);
  DECLARE v_limit, v_n INT DEFAULT 0;
  DECLARE v_id BIGINT UNSIGNED;
  DECLARE v_entry JSON;
  DECLARE v_items JSON DEFAULT JSON_ARRAY();
  DECLARE v_more TINYINT DEFAULT 0;
  DECLARE v_done TINYINT DEFAULT 0;
  DECLARE cur CURSOR FOR
    SELECT id FROM draws
     WHERE user_id = v_uid AND deleted_at IS NULL AND (v_before IS NULL OR created_at < v_before)
     ORDER BY created_at DESC, id DESC
     LIMIT 101;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_done = 1;

  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  SET v_before = mk_from_ms(CAST(mk_jstr(p_req, '$.args.before') AS UNSIGNED));
  SET v_limit = LEAST(100, GREATEST(1, COALESCE(CAST(mk_jstr(p_req, '$.args.limit') AS UNSIGNED), 30)));
  OPEN cur;
  rd: LOOP
    FETCH cur INTO v_id;
    IF v_done = 1 THEN LEAVE rd; END IF;
    IF v_n >= v_limit THEN SET v_more = 1; LEAVE rd; END IF;
    CALL mk_entry_json(v_id, v_entry);
    SET v_items = JSON_ARRAY_APPEND(v_items, '$', v_entry);
    SET v_n = v_n + 1;
  END LOOP;
  CLOSE cur;
  SET p_resp = JSON_OBJECT('items', v_items, 'has_more', v_more = 1,
                           'total', (SELECT COUNT(*) FROM draws WHERE user_id = v_uid AND deleted_at IS NULL));
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_week
-- ;;
-- Итоги последних 7 дней (сегодня + 6 предыдущих) по стихиям
CREATE PROCEDURE mk_op_week(IN p_req JSON, OUT p_resp JSON)
  READS SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_tz VARCHAR(64);
  DECLARE v_today, v_from DATE;
  DECLARE v_el VARCHAR(20);
  DECLARE v_name VARCHAR(40);
  DECLARE v_image VARCHAR(120);
  DECLARE v_cnt, v_top_cnt INT DEFAULT 0;
  DECLARE v_last_id BIGINT UNSIGNED;
  DECLARE v_last JSON;
  DECLARE v_last_ts, v_top_ts BIGINT DEFAULT 0;
  DECLARE v_top VARCHAR(20) DEFAULT NULL;
  DECLARE v_items JSON DEFAULT JSON_ARRAY();
  DECLARE v_scnt INT;
  DECLARE v_played TINYINT;
  DECLARE v_best INT;
  DECLARE v_done TINYINT DEFAULT 0;
  DECLARE cur CURSOR FOR SELECT id, name, image FROM elements WHERE active = 1 AND grant_code IS NULL ORDER BY sort, id;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_done = 1;

  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  SELECT tz, best_streak INTO v_tz, v_best FROM users WHERE id = v_uid;
  SET v_today = mk_local_day(v_tz), v_from = v_today - INTERVAL 6 DAY;
  OPEN cur;
  rd: LOOP
    FETCH cur INTO v_el, v_name, v_image;
    IF v_done = 1 THEN LEAVE rd; END IF;
    SET v_cnt = (SELECT COUNT(*) FROM draws WHERE user_id = v_uid AND deleted_at IS NULL AND element_id = v_el AND day >= v_from);
    SET v_last_id = (SELECT id FROM draws WHERE user_id = v_uid AND deleted_at IS NULL AND element_id = v_el AND day >= v_from
                      ORDER BY created_at DESC, id DESC LIMIT 1);
    SET v_last = NULL, v_last_ts = 0;
    IF v_last_id IS NOT NULL THEN
      CALL mk_entry_json(v_last_id, v_last);
      SET v_last_ts = JSON_EXTRACT(v_last, '$.ts');
    END IF;
    SET v_items = JSON_ARRAY_APPEND(v_items, '$', JSON_OBJECT('id', v_el, 'name', v_name, 'image', v_image, 'count', v_cnt, 'last', v_last));
    IF v_cnt > 0 AND (v_cnt > v_top_cnt OR (v_cnt = v_top_cnt AND v_last_ts > v_top_ts)) THEN
      SET v_top = v_el, v_top_cnt = v_cnt, v_top_ts = v_last_ts;
    END IF;
  END LOOP;
  CLOSE cur;
  CALL mk_streak(v_uid, v_today, v_scnt, v_played);
  SET p_resp = JSON_OBJECT(
    'from', DATE_FORMAT(v_from, '%Y-%m-%d'), 'to', DATE_FORMAT(v_today, '%Y-%m-%d'),
    'total', (SELECT COUNT(*) FROM draws WHERE user_id = v_uid AND deleted_at IS NULL AND day >= v_from),
    'active_days', (SELECT COUNT(DISTINCT day) FROM draws WHERE user_id = v_uid AND day >= v_from),
    'elements', v_items, 'top', v_top,
    'streak', JSON_OBJECT('count', v_scnt, 'best', GREATEST(v_best, v_scnt), 'played_today', v_played = 1,
                          'at_risk', v_played = 0 AND v_scnt > 0));
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_note
-- ;;
-- Заметка к карте; пустой текст удаляет заметку
CREATE PROCEDURE mk_op_note(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_duid VARCHAR(40);
  DECLARE v_note VARCHAR(2000);
  DECLARE v_id BIGINT UNSIGNED;
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  SET v_duid = LEFT(mk_jstr(p_req, '$.args.uid'), 40);
  SET v_note = TRIM(LEFT(COALESCE(mk_jstr(p_req, '$.args.note'), ''), 500));
  SET v_id = (SELECT id FROM draws WHERE uid = v_duid AND user_id = v_uid AND deleted_at IS NULL);
  IF v_id IS NULL THEN CALL mk_fail('not_found'); END IF;
  UPDATE draws SET note = NULLIF(v_note, ''), note_at = IF(v_note = '', NULL, UTC_TIMESTAMP(3)) WHERE id = v_id;
  CALL mk_entry_json(v_id, p_resp);
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_delete
-- ;;
CREATE PROCEDURE mk_op_delete(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_duid VARCHAR(40);
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  SET v_duid = LEFT(mk_jstr(p_req, '$.args.uid'), 40);
  IF v_duid = 'all' THEN
    UPDATE draws SET deleted_at = UTC_TIMESTAMP(3) WHERE user_id = v_uid AND deleted_at IS NULL;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM draws WHERE uid = v_duid AND user_id = v_uid) THEN CALL mk_fail('not_found'); END IF;
    UPDATE draws SET deleted_at = UTC_TIMESTAMP(3) WHERE uid = v_duid AND user_id = v_uid AND deleted_at IS NULL;
  END IF;
  SET p_resp = JSON_OBJECT('total', (SELECT COUNT(*) FROM draws WHERE user_id = v_uid AND deleted_at IS NULL));
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_profile
-- ;;
-- Анкета 18+ для пятой стихии. Младше 18 — данные не сохраняем (и стираем прежние).
CREATE PROCEDURE mk_op_profile(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_tz VARCHAR(64);
  DECLARE v_birth_s VARCHAR(20);
  DECLARE v_birth DATE;
  DECLARE v_gender VARCHAR(5);
  DECLARE v_country VARCHAR(100);
  DECLARE v_age INT;
  DECLARE v_me JSON;
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  IF COALESCE(JSON_EXTRACT(p_req, '$.args.clear') = CAST('true' AS JSON), FALSE) THEN
    UPDATE users SET birth_date = NULL, gender = NULL, country = NULL, adult_at = NULL WHERE id = v_uid;
    CALL mk_me(v_uid, v_me);
    SET p_resp = JSON_OBJECT('adult', FALSE, 'me', v_me);
  ELSE
    SET v_birth_s = LEFT(mk_jstr(p_req, '$.args.birth'), 20);
    IF v_birth_s IS NULL OR v_birth_s NOT REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN CALL mk_fail('bad_birth'); END IF;
    BEGIN   -- в строгом режиме несуществующая дата (30 февраля) — ошибка, превращаем её в bad_birth
      DECLARE CONTINUE HANDLER FOR SQLEXCEPTION, SQLWARNING SET v_birth = NULL;
      SET v_birth = STR_TO_DATE(v_birth_s, '%Y-%m-%d');
    END;
    IF v_birth IS NULL OR DATE_FORMAT(v_birth, '%Y-%m-%d') <> v_birth_s THEN CALL mk_fail('bad_birth'); END IF;
    SELECT tz INTO v_tz FROM users WHERE id = v_uid;
    SET v_age = TIMESTAMPDIFF(YEAR, v_birth, mk_local_day(v_tz));
    IF v_age < 0 OR v_age > 110 THEN CALL mk_fail('bad_birth'); END IF;
    SET v_gender = LEFT(mk_jstr(p_req, '$.args.gender'), 5);
    IF v_gender IS NULL OR v_gender NOT IN ('f', 'm') THEN CALL mk_fail('bad_gender'); END IF;
    SET v_country = LEFT(TRIM(COALESCE(mk_jstr(p_req, '$.args.country'), '')), 100);
    IF CHAR_LENGTH(v_country) < 1 OR CHAR_LENGTH(v_country) > 40 THEN CALL mk_fail('bad_country'); END IF;
    IF v_age < 18 THEN
      UPDATE users SET birth_date = NULL, gender = NULL, country = NULL, adult_at = NULL WHERE id = v_uid;
    ELSE
      UPDATE users SET birth_date = v_birth, gender = v_gender, country = v_country, adult_at = UTC_TIMESTAMP(3) WHERE id = v_uid;
    END IF;
    CALL mk_me(v_uid, v_me);
    SET p_resp = JSON_OBJECT('adult', v_age >= 18, 'me', v_me);
  END IF;
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_onboarded
-- ;;
CREATE PROCEDURE mk_op_onboarded(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  UPDATE users SET onboarded_at = COALESCE(onboarded_at, UTC_TIMESTAMP(3)) WHERE id = v_uid;
  SET p_resp = JSON_OBJECT();
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_extra
-- ;;
-- «+2 попытки» без денег — только пока settings.test_purchases = 1 (старые версии приложения). Новые покупают extra2 (op pay/buy).
CREATE PROCEDURE mk_op_extra(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_tz VARCHAR(64);
  DECLARE v_today DATE;
  DECLARE v_extra INT;
  DECLARE v_att JSON;
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  IF COALESCE(mk_setting('test_purchases'), '0') <> '1' THEN CALL mk_fail('payments_soon'); END IF;
  START TRANSACTION;
  SELECT tz INTO v_tz FROM users WHERE id = v_uid FOR UPDATE;
  SET v_today = mk_local_day(v_tz);
  INSERT IGNORE INTO attempt_days (user_id, day) VALUES (v_uid, v_today);
  SELECT extra INTO v_extra FROM attempt_days WHERE user_id = v_uid AND day = v_today FOR UPDATE;
  IF v_extra > 0 THEN CALL mk_fail('already_extended'); END IF;
  UPDATE attempt_days SET extra = CAST(mk_setting('extra_attempts') AS UNSIGNED) WHERE user_id = v_uid AND day = v_today;
  INSERT INTO audit_log (actor, action, user_id, amount, reason) VALUES ('api', 'test_extra', v_uid, 9900, 'Тестовая покупка без оплаты');
  COMMIT;
  CALL mk_attempts(v_uid, v_today, v_att);
  SET p_resp = JSON_OBJECT('attempts', v_att);
END
-- ;;

-- ===================== точка входа =====================
DROP PROCEDURE IF EXISTS mk_api
-- ;;
CREATE PROCEDURE mk_api(IN p_b64 LONGTEXT)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_raw LONGTEXT;
  DECLARE v_req JSON;
  DECLARE v_op VARCHAR(32) DEFAULT NULL;
  DECLARE v_resp JSON;
  DECLARE v_state CHAR(5);
  DECLARE v_errno INT;
  DECLARE v_msg TEXT;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_state = RETURNED_SQLSTATE, v_errno = MYSQL_ERRNO, v_msg = MESSAGE_TEXT;
    ROLLBACK;
    SET @mk_mail = NULL;
    IF v_state = '45000' THEN
      SELECT CASE v_msg
               WHEN 'auth' THEN 401 WHEN 'blocked' THEN 403 WHEN 'rate' THEN 429 WHEN 'mail_rate' THEN 429 WHEN 'code_wait' THEN 429 WHEN 'not_found' THEN 404
               WHEN 'unknown_op' THEN 404 WHEN 'no_attempts' THEN 409 WHEN 'already_extended' THEN 409
               WHEN 'payments_soon' THEN 409 WHEN 'no_money' THEN 409 WHEN 'use_balance' THEN 409 WHEN 'pay_used' THEN 409
               WHEN 'no_subscription' THEN 409 WHEN 'wallet_not_empty' THEN 409 WHEN 'no_cards' THEN 503 WHEN 'tg_off' THEN 503 WHEN 'tg_other' THEN 409 WHEN 'merge_paid' THEN 409 WHEN 'no_tg' THEN 409 ELSE 400 END AS status,
             NULL AS mail, JSON_OBJECT('ok', FALSE, 'error', JSON_OBJECT('code', v_msg, 'message',
               CASE v_msg
                 WHEN 'auth'             THEN 'Войдите заново'
                 WHEN 'blocked'          THEN 'Аккаунт заблокирован. Напишите в поддержку'
                 WHEN 'bad_request'      THEN 'Неверный запрос'
                 WHEN 'bad_phone'        THEN 'Введите номер полностью: 10 цифр после +7'
                 WHEN 'bad_name'         THEN 'Введите имя — хотя бы две буквы'
                 WHEN 'no_consent'       THEN 'Нужно согласие с соглашением и политикой'
                 WHEN 'bad_code'         THEN 'Неверный код'
                 WHEN 'bad_email'        THEN 'Проверьте адрес почты'
                 WHEN 'code_expired'     THEN 'Код устарел — запросите новый'
                 WHEN 'code_wait'        THEN 'Письмо уже отправлено. Новое можно запросить через минуту'
                 WHEN 'mail_rate'        THEN 'Слишком много писем. Попробуйте через час'
                 WHEN 'use_email'        THEN 'Вход теперь по почте. Обновите страницу'
                 WHEN 'rate'             THEN 'Слишком много попыток. Подождите 15 минут'
                 WHEN 'no_attempts'      THEN 'Попытки на сегодня закончились'
                 WHEN 'already_extended' THEN 'Расширение уже куплено сегодня'
                 WHEN 'payments_soon'    THEN 'Оплата скоро появится'
                 WHEN 'no_money'         THEN 'Не хватает денег на балансе'
                 WHEN 'use_balance'      THEN 'На балансе хватает денег — оплатите с баланса'
                 WHEN 'bad_product'      THEN 'Такого товара нет'
                 WHEN 'bad_amount'       THEN 'Проверьте сумму'
                 WHEN 'pay_used'         THEN 'Этот счёт уже закрыт. Начните оплату заново'
                 WHEN 'no_subscription'  THEN 'Подписка не оформлена'
                 WHEN 'wallet_not_empty' THEN 'На балансе остались деньги. Напишите нам — вернём их, затем удалим аккаунт'
                 WHEN 'not_found'        THEN 'Запись не найдена'
                 WHEN 'bad_birth'        THEN 'Проверьте дату рождения'
                 WHEN 'bad_gender'       THEN 'Выберите пол'
                 WHEN 'bad_country'      THEN 'Выберите страну'
                 WHEN 'no_cards'         THEN 'Колода временно недоступна — попробуйте позже'
                 WHEN 'unknown_op'       THEN 'Неизвестный метод'
                 WHEN 'tg_off'           THEN 'Вход через Telegram временно недоступен'
                 WHEN 'tg_bad'           THEN 'Не удалось проверить данные Telegram. Закройте игру и откройте её из бота заново'
                 WHEN 'tg_expired'       THEN 'Данные Telegram устарели. Закройте игру и откройте её из бота заново'
                 WHEN 'no_account'       THEN 'На сайте нет аккаунта с этой почтой'
                 WHEN 'tg_other'         THEN 'Эта почта уже привязана к другому аккаунту Telegram'
                 WHEN 'merge_paid'       THEN 'Не получилось объединить аккаунты автоматически. Напишите нам — объединим вручную'
                 WHEN 'no_tg'            THEN 'Напоминания приходят от бота в Telegram — включите их в игре внутри Telegram'
                 WHEN 'bad_hour'         THEN 'Выберите время напоминания'
                 ELSE 'Ошибка' END)) AS body;
    ELSE
      INSERT INTO api_errors (op, sql_state, errno, message) VALUES (v_op, v_state, v_errno, LEFT(v_msg, 500));
      SELECT 500 AS status, NULL AS mail,
             JSON_OBJECT('ok', FALSE, 'error', JSON_OBJECT('code', 'internal', 'message', 'Сервер не смог выполнить запрос. Попробуйте ещё раз')) AS body;
    END IF;
  END;

  SET @mk_mail = NULL;   -- письмо, которое n8n должен отправить после ответа процедуры (только send_code)
  SET v_raw = CONVERT(FROM_BASE64(p_b64) USING utf8mb4);
  IF v_raw IS NULL OR NOT JSON_VALID(v_raw) THEN CALL mk_fail('bad_request'); END IF;
  SET v_req = CAST(v_raw AS JSON);
  SET v_op = LEFT(mk_jstr(v_req, '$.op'), 32);
  CASE v_op
    WHEN 'send_code' THEN CALL mk_op_send_code(v_req, v_resp);
    WHEN 'login'     THEN CALL mk_op_login(v_req, v_resp);
    WHEN 'tg_login'  THEN CALL mk_op_tg_login(v_req, v_resp);   -- 007_telegram.sql
    WHEN 'tg_link'   THEN CALL mk_op_tg_link(v_req, v_resp);    -- 007_telegram.sql
    WHEN 'remind'    THEN CALL mk_op_remind(v_req, v_resp);     -- 008_tg_remind.sql
    WHEN 'logout'    THEN CALL mk_op_logout(v_req, v_resp);
    WHEN 'erase'     THEN CALL mk_op_erase(v_req, v_resp);
    WHEN 'me'        THEN CALL mk_op_me(v_req, v_resp);
    WHEN 'draw'      THEN CALL mk_op_draw(v_req, v_resp);
    WHEN 'diary'     THEN CALL mk_op_diary(v_req, v_resp);
    WHEN 'week'      THEN CALL mk_op_week(v_req, v_resp);
    WHEN 'note'      THEN CALL mk_op_note(v_req, v_resp);
    WHEN 'delete'    THEN CALL mk_op_delete(v_req, v_resp);
    WHEN 'profile'   THEN CALL mk_op_profile(v_req, v_resp);
    WHEN 'onboarded' THEN CALL mk_op_onboarded(v_req, v_resp);
    WHEN 'extra'     THEN CALL mk_op_extra(v_req, v_resp);
    WHEN 'wallet'    THEN CALL mk_op_wallet(v_req, v_resp);
    WHEN 'pay'       THEN CALL mk_op_pay(v_req, v_resp);
    WHEN 'pay_status' THEN CALL mk_op_pay_status(v_req, v_resp);
    WHEN 'buy'       THEN CALL mk_op_buy(v_req, v_resp);
    WHEN 'sub_renew' THEN CALL mk_op_sub_renew(v_req, v_resp);
    WHEN 'track'     THEN CALL mk_op_track(v_req, v_resp);      -- 010_funnel.sql
    ELSE CALL mk_fail('unknown_op');
  END CASE;
  SELECT 200 AS status, @mk_mail AS mail, JSON_OBJECT('ok', TRUE, 'data', v_resp) AS body;
END
-- ;;

-- ===================== колода =====================
DROP PROCEDURE IF EXISTS mk_cards_sync
-- ;;
-- Загрузка колоды из predictions.json (передаётся base64). Карт, которых нет в файле, — active=0.
CREATE PROCEDURE mk_cards_sync(IN p_b64 LONGTEXT)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_raw LONGTEXT;
  DECLARE v_j JSON;
  DECLARE v_cards INT;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;
  SET v_raw = CONVERT(FROM_BASE64(p_b64) USING utf8mb4);
  IF v_raw IS NULL OR NOT JSON_VALID(v_raw) THEN CALL mk_fail('bad_request'); END IF;
  SET v_j = CAST(v_raw AS JSON);
  SET v_cards = (SELECT COUNT(*) FROM JSON_TABLE(v_j, '$.elements[*].cards[*]' COLUMNS (id VARCHAR(40) PATH '$.id', t VARCHAR(500) PATH '$.text')) x
                  WHERE x.id IS NOT NULL AND x.t IS NOT NULL);
  IF v_cards = 0 THEN CALL mk_fail('no_cards'); END IF;
  START TRANSACTION;
  INSERT INTO elements (id, name, theme, image, sort, active)
  SELECT id, name, theme, image, rn, 1
    FROM JSON_TABLE(v_j, '$.elements[*]' COLUMNS (rn FOR ORDINALITY, id VARCHAR(20) PATH '$.id', name VARCHAR(40) PATH '$.name',
                                                  theme VARCHAR(200) PATH '$.theme', image VARCHAR(120) PATH '$.image')) x
   WHERE x.id IS NOT NULL
  ON DUPLICATE KEY UPDATE name = VALUES(name), theme = VALUES(theme), image = VALUES(image), sort = VALUES(sort), active = 1;
  UPDATE elements e SET e.active = 0
   WHERE e.grant_code IS NULL
     AND e.id NOT IN (SELECT id FROM JSON_TABLE(v_j, '$.elements[*]' COLUMNS (id VARCHAR(20) PATH '$.id')) x WHERE id IS NOT NULL);
  INSERT INTO cards (id, element_id, text, detail, sort, active, updated_at)
  SELECT cid, eid, ctext, COALESCE(cdetail, ''), crn, 1, UTC_TIMESTAMP(3)
    FROM JSON_TABLE(v_j, '$.elements[*]' COLUMNS (
           eid VARCHAR(20) PATH '$.id',
           NESTED PATH '$.cards[*]' COLUMNS (crn FOR ORDINALITY, cid VARCHAR(40) PATH '$.id', ctext VARCHAR(500) PATH '$.text',
                                             cdetail VARCHAR(500) PATH '$.detail'))) x
   WHERE cid IS NOT NULL AND ctext IS NOT NULL
  ON DUPLICATE KEY UPDATE
    updated_at = IF(BINARY cards.text <> BINARY VALUES(text) OR BINARY cards.detail <> BINARY VALUES(detail) OR cards.element_id <> VALUES(element_id) OR cards.active = 0,
                    UTC_TIMESTAMP(3), cards.updated_at),
    element_id = VALUES(element_id), text = VALUES(text), detail = VALUES(detail), sort = VALUES(sort), active = 1;
  UPDATE cards c SET c.active = 0
   WHERE c.id NOT IN (SELECT cid FROM JSON_TABLE(v_j, '$.elements[*].cards[*]' COLUMNS (cid VARCHAR(40) PATH '$.id')) x WHERE cid IS NOT NULL);
  UPDATE settings SET v = LEFT(COALESCE(mk_jstr(v_j, '$.version'), ''), 255) WHERE k = 'deck_version';
  COMMIT;
  SELECT (SELECT COUNT(*) FROM elements WHERE active = 1) AS elements_active,
         (SELECT COUNT(*) FROM cards WHERE active = 1) AS cards_active,
         (SELECT COUNT(*) FROM cards WHERE active = 0) AS cards_inactive,
         mk_setting('deck_version') AS deck_version;
END
