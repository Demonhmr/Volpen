-- 009: гостевая карта (20.11.2026).
-- На сайте без входа можно вытянуть одну карту в день: её выбирает браузер из открытой колоды (data/predictions.json),
-- сервер в этом не участвует и ничего о госте не хранит. При входе по почте клиент передаёт id этой карты
-- (args.guest_card в op login) — она записывается в дневник как первая карта сегодняшнего дня.
-- Условия: у игрока сегодня (по его поясу) ещё нет карт и есть свободная попытка; карта активна, стихия без права (grant_code).
-- Иначе карта просто не сохраняется (guest_saved = false), вход проходит как обычно.
-- Карта из открытой колоды — подмена id клиентом ничего не даёт: попытка тратится так же, как при обычном draw.
-- Порядок применения: после 002 (mk_op_login вызывает mk_claim_card) и 005 (mk_daily_base).

DROP PROCEDURE IF EXISTS mk_claim_card
-- ;;
-- Вызывается внутри транзакции mk_op_login (своей транзакции не открывает).
CREATE PROCEDURE mk_claim_card(IN p_uid BIGINT UNSIGNED, IN p_card VARCHAR(40), OUT p_saved TINYINT)
  MODIFIES SQL DATA
proc: BEGIN
  DECLARE v_tz VARCHAR(64);
  DECLARE v_today DATE;
  DECLARE v_used, v_extra, v_bonus, v_base INT DEFAULT 0;
  DECLARE v_card, v_el VARCHAR(40);
  DECLARE v_el_name VARCHAR(40);
  DECLARE v_image VARCHAR(120);
  DECLARE v_text, v_detail VARCHAR(500);
  DECLARE v_source VARCHAR(5);
  DECLARE v_cnt INT;
  DECLARE v_played TINYINT;
  DECLARE v_nf TINYINT DEFAULT 0;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_nf = 1;

  SET p_saved = 0;
  IF p_card IS NULL OR p_card = '' THEN LEAVE proc; END IF;
  SELECT tz INTO v_tz FROM users WHERE id = p_uid FOR UPDATE;
  IF v_nf = 1 THEN LEAVE proc; END IF;
  SET v_today = mk_local_day(v_tz);
  IF EXISTS (SELECT 1 FROM draws WHERE user_id = p_uid AND day = v_today) THEN LEAVE proc; END IF;

  SELECT c.id, c.element_id, e.name, e.image, c.text, c.detail INTO v_card, v_el, v_el_name, v_image, v_text, v_detail
    FROM cards c JOIN elements e ON e.id = c.element_id
   WHERE c.id = p_card AND c.active = 1 AND e.active = 1 AND e.grant_code IS NULL;
  IF v_nf = 1 THEN LEAVE proc; END IF;

  INSERT IGNORE INTO attempt_days (user_id, day) VALUES (p_uid, v_today);
  SELECT used, extra, bonus INTO v_used, v_extra, v_bonus FROM attempt_days WHERE user_id = p_uid AND day = v_today FOR UPDATE;
  SET v_base = mk_daily_base(p_uid);
  IF v_used >= v_base + v_extra + v_bonus THEN LEAVE proc; END IF;
  SET v_source = CASE WHEN v_used < v_base THEN 'base' WHEN v_used < v_base + v_extra THEN 'extra' ELSE 'bonus' END;

  INSERT IGNORE INTO deck_state (user_id, card_id, seen_at) VALUES (p_uid, v_card, UTC_TIMESTAMP(3));
  UPDATE attempt_days SET used = used + 1 WHERE user_id = p_uid AND day = v_today;
  INSERT INTO draws (uid, user_id, day, card_id, element_id, element_name, image, text, detail, source, created_at)
  VALUES (LOWER(HEX(RANDOM_BYTES(8))), p_uid, v_today, v_card, v_el, v_el_name, v_image, v_text, v_detail, v_source, UTC_TIMESTAMP(3));
  CALL mk_streak(p_uid, v_today, v_cnt, v_played);
  UPDATE users SET best_streak = GREATEST(best_streak, v_cnt) WHERE id = p_uid;
  SET p_saved = 1;
END
-- ;;
