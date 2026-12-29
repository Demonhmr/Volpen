-- Сроки хранения и удаление аккаунта (обещано в политике конфиденциальности, редакция 24.10.2026).
-- Можно применять повторно: tools/dbq.sh sql/003_retention.sql
--
-- Сроки:
--   login_attempts (почта/телефон + IP попыток входа) — 30 дней
--   login_codes (почта, IP, отпечаток кода)          — 1 день
--   sessions (IP, браузер) после истечения/выхода — 30 дней
--   api_errors (техническая ошибка, без личных данных) — 30 дней (как в политике)
--
-- Удаление аккаунта: игрок сам — в профиле приложения (op erase в 002_api.sql, подтверждение кодом из письма);
-- оператор по запросу на почту: CALL mk_user_erase('name@mail.ru', 'запрос на почту 24.10');
-- (старые аккаунты — по телефону: '+79161234567'). Стирает все записи игрока; в audit_log остаётся только факт удаления.
-- Если у игрока были оплаты, проводки и счета удалять нельзя (налоговый учёт): тогда строка users
-- обезличивается (почта, телефон, имя, анкета стираются, вход закрыт), а платежи остаются без личных данных.
-- Остаток на балансе до удаления нужно вернуть (mk_refund) — иначе процедура откажет (wallet_not_empty).

DROP EVENT IF EXISTS mk_retention_daily
-- ;;
CREATE EVENT mk_retention_daily
  ON SCHEDULE EVERY 1 DAY STARTS (UTC_DATE() + INTERVAL 1 DAY + INTERVAL 1 HOUR)
  COMMENT 'MK: чистка журналов по срокам из политики конфиденциальности'
  DO BEGIN
    DELETE FROM login_attempts WHERE created_at < UTC_TIMESTAMP(3) - INTERVAL 30 DAY;
    DELETE FROM login_codes WHERE created_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY;
    DELETE FROM sessions
     WHERE COALESCE(revoked_at, expires_at) < UTC_TIMESTAMP(3) - INTERVAL 30 DAY;
    DELETE FROM api_errors WHERE created_at < UTC_TIMESTAMP(3) - INTERVAL 30 DAY;
  END
-- ;;
DROP PROCEDURE IF EXISTS mk_user_erase
-- ;;
-- Для оператора: по почте или телефону. Печатает 'erased'.
CREATE PROCEDURE mk_user_erase(IN p_who VARCHAR(254), IN p_reason VARCHAR(255))
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  SELECT id INTO v_uid FROM users WHERE email = LOWER(TRIM(p_who)) OR phone = TRIM(p_who) LIMIT 1;
  IF v_uid IS NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'not_found';
  END IF;
  CALL mk_user_erase_uid(v_uid, 'operator', p_reason);
  SELECT 'erased' AS result;
END
-- ;;
DROP PROCEDURE IF EXISTS mk_user_erase_uid
-- ;;
-- Ядро удаления (без вывода — вызывается и из mk_api, op erase: игрок удаляет себя сам, actor 'user').
CREATE PROCEDURE mk_user_erase_uid(IN p_uid BIGINT UNSIGNED, IN p_actor VARCHAR(64), IN p_reason VARCHAR(255))
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_phone VARCHAR(16);
  DECLARE v_email VARCHAR(254);
  DECLARE v_tg BIGINT UNSIGNED;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;

  SELECT id, phone, email, tg_id INTO v_uid, v_phone, v_email, v_tg FROM users WHERE id = p_uid;
  IF v_uid IS NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'not_found';
  END IF;

  IF COALESCE((SELECT balance FROM accounts WHERE user_id = v_uid AND kind = 'wallet'), 0) <> 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'wallet_not_empty';
  END IF;

  START TRANSACTION;
    DELETE FROM sessions       WHERE user_id = v_uid;
    DELETE FROM login_attempts WHERE phone = v_phone OR email = v_email;
    DELETE FROM login_codes    WHERE email = v_email;
    DELETE FROM attempt_days   WHERE user_id = v_uid;
    DELETE FROM deck_state     WHERE user_id = v_uid;
    DELETE FROM draws          WHERE user_id = v_uid;
    DELETE FROM referrals      WHERE invitee_id = v_uid OR inviter_id = v_uid;
    UPDATE users     SET invited_by = NULL WHERE invited_by = v_uid;
    UPDATE audit_log SET user_id = NULL, data = NULL WHERE user_id = v_uid;
    DELETE FROM subscriptions  WHERE user_id = v_uid;
    DELETE FROM tg_reminders   WHERE tg_id = v_tg;                       -- напоминания бота (008)
    IF EXISTS (SELECT 1 FROM payments WHERE user_id = v_uid) OR EXISTS (SELECT 1 FROM ledger_tx WHERE user_id = v_uid) THEN
      UPDATE payments SET raw_result = NULL WHERE user_id = v_uid;          -- в уведомлениях Robokassa бывает e-mail плательщика
      UPDATE users SET phone = CONCAT('erased-', id), email = NULL, tg_id = NULL, name = '—', status = 'blocked', birth_date = NULL, gender = NULL,
             country = NULL, adult_at = NULL, consent_version = NULL, last_seen_at = NULL, tz_changed_at = NULL
       WHERE id = v_uid;
    ELSE
      DELETE FROM accounts WHERE user_id = v_uid AND balance = 0;
      DELETE FROM users WHERE id = v_uid;
    END IF;
    INSERT INTO audit_log (actor, action, user_id, reason)
    VALUES (p_actor, 'user_erase', NULL, LEFT(COALESCE(p_reason, ''), 255));
  COMMIT;
END
