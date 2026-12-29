-- MK — деньги, Robokassa, подписка (этап 2–3). Применение: tools/dbq.sh sql/005_billing_api.sql (можно повторно).
-- Вызовы из приложения идут через mk_api (002_api.sql): op = wallet | pay | pay_status | buy | sub_renew.
-- Уведомление Robokassa (ResultURL) — отдельная точка входа mk_rk_result (сценарий n8n «MK · Robokassa Result»).
--
-- Порядок блокировок везде один: users → payments/subscriptions → accounts (по возрастанию id). Так нет взаимных блокировок.
-- Подпись Robokassa считается здесь, пароли — в таблице secrets (n8n без платной лицензии не умеет хранить переменные,
-- а доступ сценариев к переменным окружения на общем сервере n8n не включаем).

DROP FUNCTION IF EXISTS mk_rub
-- ;;
CREATE FUNCTION mk_rub(p_kop BIGINT) RETURNS VARCHAR(24)   -- 9900 → '99.00' (формат OutSum)
  DETERMINISTIC NO SQL
  RETURN CONCAT(p_kop DIV 100, '.', LPAD(p_kop MOD 100, 2, '0'))
-- ;;
DROP FUNCTION IF EXISTS mk_secret
-- ;;
CREATE FUNCTION mk_secret(p_k VARCHAR(64)) RETURNS VARCHAR(255)
  READS SQL DATA
  RETURN (SELECT v FROM secrets WHERE k = p_k)
-- ;;
DROP FUNCTION IF EXISTS mk_rk_hash
-- ;;
CREATE FUNCTION mk_rk_hash(p_s VARCHAR(2000)) RETURNS CHAR(64)
  READS SQL DATA
  RETURN IF(mk_setting('rk_hash') = 'md5', MD5(p_s), SHA2(p_s, 256))
-- ;;
DROP FUNCTION IF EXISTS mk_payments_ready
-- ;;
-- Можно ли сейчас выставлять счета: есть логин магазина и пароль №1 нужного режима
CREATE FUNCTION mk_payments_ready() RETURNS TINYINT
  READS SQL DATA
  RETURN mk_secret('rk_login') IS NOT NULL
     AND mk_secret(IF(mk_setting('rk_test') = '1', 'rk_test_pass1', 'rk_pass1')) IS NOT NULL
-- ;;
DROP FUNCTION IF EXISTS mk_wallet_balance
-- ;;
CREATE FUNCTION mk_wallet_balance(p_uid BIGINT UNSIGNED) RETURNS BIGINT
  READS SQL DATA
  RETURN COALESCE((SELECT balance FROM accounts WHERE user_id = p_uid AND kind = 'wallet'), 0)
-- ;;
DROP FUNCTION IF EXISTS mk_daily_base
-- ;;
-- Бесплатных попыток в день: из действующей подписки (права products.grants.daily_attempts) или из настроек
CREATE FUNCTION mk_daily_base(p_uid BIGINT UNSIGNED) RETURNS INT
  READS SQL DATA
  RETURN GREATEST(CAST(mk_setting('base_attempts') AS UNSIGNED),
           COALESCE((SELECT MAX(CAST(JSON_EXTRACT(p.grants, '$.daily_attempts') AS UNSIGNED))
                       FROM subscriptions s JOIN products p ON p.code = s.product_code
                      WHERE s.user_id = p_uid AND s.status = 'active' AND s.ends_at > UTC_TIMESTAMP(3)), 0))
-- ;;

-- ===================== проводки =====================
DROP PROCEDURE IF EXISTS mk_lock_user
-- ;;
-- Блокирует строку игрока до конца транзакции: все денежные операции одного игрока идут по очереди
CREATE PROCEDURE mk_lock_user(IN p_uid BIGINT UNSIGNED)
  MODIFIES SQL DATA
BEGIN
  DECLARE v BIGINT UNSIGNED;
  SELECT id INTO v FROM users WHERE id = p_uid FOR UPDATE;
END
-- ;;
DROP PROCEDURE IF EXISTS mk_account_id
-- ;;
CREATE PROCEDURE mk_account_id(IN p_uid BIGINT UNSIGNED, IN p_kind VARCHAR(16), OUT p_id BIGINT UNSIGNED)
  MODIFIES SQL DATA
BEGIN
  INSERT IGNORE INTO accounts (user_id, kind) VALUES (p_uid, p_kind);
  SET p_id = (SELECT id FROM accounts WHERE user_id = p_uid AND kind = p_kind);
END
-- ;;
DROP PROCEDURE IF EXISTS mk_post
-- ;;
-- Одна операция журнала: p_amount (>0) переходит со счёта p_from на счёт p_to. Вызывать внутри транзакции.
-- Кошелёк игрока в минус не уходит (no_money). Повтор с тем же p_idem — ошибка уникальности: вызывающий проверяет заранее.
CREATE PROCEDURE mk_post(IN p_kind VARCHAR(16), IN p_idem VARCHAR(80), IN p_uid BIGINT UNSIGNED, IN p_pay BIGINT UNSIGNED,
                         IN p_prod VARCHAR(32), IN p_title VARCHAR(100), IN p_from BIGINT UNSIGNED, IN p_to BIGINT UNSIGNED,
                         IN p_amount BIGINT, IN p_by VARCHAR(64), IN p_comment VARCHAR(255))
  MODIFIES SQL DATA
BEGIN
  DECLARE v_tx BIGINT UNSIGNED;
  DECLARE v_from_kind VARCHAR(16);
  DECLARE v_from_bal, v_to_bal BIGINT;
  IF p_amount IS NULL OR p_amount <= 0 OR p_from = p_to THEN CALL mk_fail('bad_amount'); END IF;
  -- блокируем оба счёта в порядке id
  SELECT balance INTO v_from_bal FROM accounts WHERE id = LEAST(p_from, p_to) FOR UPDATE;
  SELECT balance INTO v_from_bal FROM accounts WHERE id = GREATEST(p_from, p_to) FOR UPDATE;
  SELECT kind, balance INTO v_from_kind, v_from_bal FROM accounts WHERE id = p_from;
  SELECT balance INTO v_to_bal FROM accounts WHERE id = p_to;
  IF v_from_kind IS NULL OR v_to_bal IS NULL THEN CALL mk_fail('bad_account'); END IF;
  IF v_from_kind = 'wallet' AND v_from_bal < p_amount THEN CALL mk_fail('no_money'); END IF;
  INSERT INTO ledger_tx (kind, idem_key, user_id, payment_id, product_code, amount, title, created_by, comment)
  VALUES (p_kind, p_idem, p_uid, p_pay, p_prod, p_amount, p_title, p_by, p_comment);
  SET v_tx = LAST_INSERT_ID();
  UPDATE accounts SET balance = balance - p_amount WHERE id = p_from;
  UPDATE accounts SET balance = balance + p_amount WHERE id = p_to;
  INSERT INTO ledger_entries (tx_id, account_id, amount, balance_after) VALUES
    (v_tx, p_from, -p_amount, v_from_bal - p_amount),
    (v_tx, p_to,    p_amount, v_to_bal + p_amount);
END
-- ;;

-- ===================== товары =====================
DROP PROCEDURE IF EXISTS mk_grant
-- ;;
-- Выдать права товара. Внутри транзакции, строка users игрока уже заблокирована.
CREATE PROCEDURE mk_grant(IN p_uid BIGINT UNSIGNED, IN p_code VARCHAR(32))
  MODIFIES SQL DATA
BEGIN
  DECLARE v_kind VARCHAR(16);
  DECLARE v_grants JSON;
  DECLARE v_days INT;
  DECLARE v_today DATE;
  DECLARE v_extra INT;
  DECLARE v_sid BIGINT UNSIGNED;
  DECLARE v_status VARCHAR(10);
  DECLARE v_ends DATETIME(3);
  DECLARE v_nf TINYINT DEFAULT 0;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_nf = 1;
  SELECT kind, grants, period_days INTO v_kind, v_grants, v_days FROM products WHERE code = p_code;
  IF v_nf = 1 THEN CALL mk_fail('bad_product'); END IF;
  IF v_kind = 'extra' THEN
    SET v_today = mk_local_day((SELECT tz FROM users WHERE id = p_uid));
    INSERT IGNORE INTO attempt_days (user_id, day) VALUES (p_uid, v_today);
    SELECT extra INTO v_extra FROM attempt_days WHERE user_id = p_uid AND day = v_today FOR UPDATE;
    IF v_extra > 0 THEN CALL mk_fail('already_extended'); END IF;
    UPDATE attempt_days SET extra = CAST(JSON_EXTRACT(v_grants, '$.extra_attempts') AS UNSIGNED)
     WHERE user_id = p_uid AND day = v_today;
  ELSE
    SET v_nf = 0;
    SELECT id, status, ends_at INTO v_sid, v_status, v_ends FROM subscriptions WHERE user_id = p_uid FOR UPDATE;
    IF v_nf = 1 THEN
      INSERT INTO subscriptions (user_id, product_code, starts_at, ends_at)
      VALUES (p_uid, p_code, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3) + INTERVAL v_days DAY);
    ELSEIF v_status = 'active' AND v_ends > UTC_TIMESTAMP(3) THEN
      UPDATE subscriptions SET ends_at = ends_at + INTERVAL v_days DAY, product_code = p_code WHERE id = v_sid;   -- продлеваем от конца
    ELSE
      UPDATE subscriptions SET product_code = p_code, starts_at = UTC_TIMESTAMP(3), ends_at = UTC_TIMESTAMP(3) + INTERVAL v_days DAY,
             status = 'active', ended_at = NULL WHERE id = v_sid;
    END IF;
  END IF;
END
-- ;;
DROP PROCEDURE IF EXISTS mk_purchase
-- ;;
-- Покупка товара с кошелька: выдача прав + проводка кошелёк → выручка. Внутри транзакции, users заблокирован.
CREATE PROCEDURE mk_purchase(IN p_uid BIGINT UNSIGNED, IN p_code VARCHAR(32), IN p_idem VARCHAR(80),
                             IN p_pay BIGINT UNSIGNED, IN p_by VARCHAR(64))
  MODIFIES SQL DATA
BEGIN
  DECLARE v_price BIGINT;
  DECLARE v_title VARCHAR(60);
  DECLARE v_wallet, v_rev BIGINT UNSIGNED;
  SELECT price, short_title INTO v_price, v_title FROM products WHERE code = p_code AND active = 1;
  IF v_price IS NULL THEN CALL mk_fail('bad_product'); END IF;
  CALL mk_account_id(p_uid, 'wallet', v_wallet);
  CALL mk_account_id(0, 'revenue', v_rev);
  IF mk_wallet_balance(p_uid) < v_price THEN CALL mk_fail('no_money'); END IF;
  CALL mk_grant(p_uid, p_code);
  CALL mk_post('purchase', p_idem, p_uid, p_pay, p_code, v_title, v_wallet, v_rev, v_price, p_by, NULL);
END
-- ;;

-- ===================== данные для приложения =====================
DROP PROCEDURE IF EXISTS mk_sub_json
-- ;;
CREATE PROCEDURE mk_sub_json(IN p_uid BIGINT UNSIGNED, OUT p_json JSON)
  READS SQL DATA
BEGIN
  SET p_json = NULL;
  SELECT JSON_OBJECT('product', s.product_code, 'title', p.short_title, 'price', p.price,
                     'since', mk_ms(s.starts_at), 'ends', mk_ms(s.ends_at), 'renew', s.renew_from_wallet = 1,
                     'days_left', GREATEST(0, CEIL(TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(3), s.ends_at) / 86400)),
                     'ends_soon', s.ends_at < UTC_TIMESTAMP(3) + INTERVAL CAST(mk_setting('sub_remind_days') AS UNSIGNED) DAY,
                     'daily_attempts', CAST(JSON_EXTRACT(p.grants, '$.daily_attempts') AS UNSIGNED))
    INTO p_json
    FROM subscriptions s JOIN products p ON p.code = s.product_code
   WHERE s.user_id = p_uid AND s.status = 'active' AND s.ends_at > UTC_TIMESTAMP(3);
END
-- ;;
DROP PROCEDURE IF EXISTS mk_shop_json
-- ;;
-- Товары, баланс, подписка, режим оплаты — для me и wallet
CREATE PROCEDURE mk_shop_json(IN p_uid BIGINT UNSIGNED, OUT p_json JSON)
  READS SQL DATA
BEGIN
  DECLARE v_sub JSON;
  CALL mk_sub_json(p_uid, v_sub);
  SET p_json = JSON_OBJECT(
    'balance', mk_wallet_balance(p_uid),
    'subscription', v_sub,
    'products', (SELECT JSON_ARRAYAGG(JSON_OBJECT('code', code, 'title', short_title, 'kind', kind, 'price', price,
                                                  'period_days', period_days, 'grants', grants, 'sort', sort))
                   FROM products WHERE active = 1),
    'payments', JSON_OBJECT('ready', mk_payments_ready() = 1, 'test', mk_setting('rk_test') = '1',
                            'topup_min', CAST(mk_setting('topup_min') AS UNSIGNED),
                            'topup_max', CAST(mk_setting('topup_max') AS UNSIGNED)));
END
-- ;;
DROP PROCEDURE IF EXISTS mk_payment_json
-- ;;
CREATE PROCEDURE mk_payment_json(IN p_id BIGINT UNSIGNED, OUT p_json JSON)
  READS SQL DATA
  SELECT JSON_OBJECT('inv', p.id, 'status', p.status, 'purpose', p.purpose, 'product', p.product_code, 'amount', p.amount,
                     'title', COALESCE(pr.short_title, 'Пополнение баланса'), 'note', p.note, 'test', p.is_test = 1,
                     'ts', mk_ms(p.created_at), 'paid_ts', mk_ms(p.paid_at))
    INTO p_json
    FROM payments p LEFT JOIN products pr ON pr.code = p.product_code
   WHERE p.id = p_id
-- ;;

-- ===================== операции API =====================
DROP PROCEDURE IF EXISTS mk_op_wallet
-- ;;
-- Кошелёк: баланс, подписка, товары и история (оплаты, покупки с баланса, продления, возвраты, корректировки)
CREATE PROCEDURE mk_op_wallet(IN p_req JSON, OUT p_resp JSON)
  READS SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_shop JSON;
  DECLARE v_items JSON DEFAULT JSON_ARRAY();
  DECLARE v_item JSON;
  DECLARE v_done TINYINT DEFAULT 0;
  DECLARE cur CURSOR FOR
    SELECT j FROM (
      SELECT p.created_at AS ts, p.id AS ord,
             JSON_OBJECT('kind', 'payment', 'ts', mk_ms(p.created_at), 'inv', p.id, 'status', p.status, 'note', p.note,
                         'title', IF(p.purpose = 'topup', 'Пополнение баланса', CONCAT('Оплата: ', pr.short_title)),
                         'amount', p.amount, 'test', p.is_test = 1) AS j
        FROM payments p LEFT JOIN products pr ON pr.code = p.product_code
       WHERE p.user_id = v_uid
      UNION ALL
      SELECT t.created_at, t.id,
             JSON_OBJECT('kind', t.kind, 'ts', mk_ms(t.created_at), 'status', 'done', 'note', NULL,
                         'title', CASE t.kind WHEN 'purchase' THEN CONCAT('С баланса: ', t.title)
                                              WHEN 'renew'    THEN CONCAT('Продление с баланса: ', t.title)
                                              WHEN 'refund'   THEN 'Возврат денег'
                                              ELSE CONCAT('Корректировка', IF(t.comment IS NULL, '', CONCAT(': ', t.comment))) END,
                         'amount', IF(t.kind = 'adjust',
                                      (SELECT e.amount FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
                                        WHERE e.tx_id = t.id AND a.kind = 'wallet' LIMIT 1),
                                      -t.amount),
                         'test', FALSE)
        FROM ledger_tx t
       WHERE t.user_id = v_uid AND t.kind <> 'topup'
         AND NOT (t.kind = 'purchase' AND t.payment_id IS NOT NULL)   -- покупка сразу после оплаты уже видна строкой оплаты
    ) h ORDER BY ts DESC, ord DESC LIMIT 50;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_done = 1;
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  OPEN cur;
  rd: LOOP
    FETCH cur INTO v_item;
    IF v_done = 1 THEN LEAVE rd; END IF;
    SET v_items = JSON_ARRAY_APPEND(v_items, '$', v_item);
  END LOOP;
  CLOSE cur;
  CALL mk_shop_json(v_uid, v_shop);
  SET p_resp = JSON_SET(v_shop, '$.history', v_items);
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_buy
-- ;;
-- Покупка с баланса: args.product, args.idem (необязательно — защита от двойного нажатия)
CREATE PROCEDURE mk_op_buy(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_code VARCHAR(32);
  DECLARE v_idem VARCHAR(80);
  DECLARE v_me JSON;
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  SET v_code = LEFT(mk_jstr(p_req, '$.args.product'), 32);
  SET v_idem = LEFT(REGEXP_REPLACE(COALESCE(mk_jstr(p_req, '$.args.idem'), ''), '[^A-Za-z0-9_-]', ''), 40);
  SET v_idem = CONCAT('buy:', v_uid, ':', IF(v_idem = '', LOWER(HEX(RANDOM_BYTES(8))), v_idem));
  START TRANSACTION;
  CALL mk_lock_user(v_uid);
  IF NOT EXISTS (SELECT 1 FROM ledger_tx WHERE idem_key = v_idem) THEN
    CALL mk_purchase(v_uid, v_code, v_idem, NULL, 'api');
  END IF;
  COMMIT;
  CALL mk_me(v_uid, v_me);
  SET p_resp = JSON_OBJECT('me', v_me);
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_pay
-- ;;
DROP FUNCTION IF EXISTS mk_urlencode
-- ;;
-- URL-кодирование по RFC 3986 (буквы, цифры и -._~ как есть, остальное — %XX по байтам UTF-8)
CREATE FUNCTION mk_urlencode(p_s TEXT) RETURNS TEXT CHARSET utf8mb4
  DETERMINISTIC NO SQL
BEGIN
  DECLARE v_h LONGTEXT DEFAULT HEX(CONVERT(COALESCE(p_s, '') USING utf8mb4));
  DECLARE v_i INT DEFAULT 1;
  DECLARE v_n INT DEFAULT CHAR_LENGTH(v_h);
  DECLARE v_b CHAR(2);
  DECLARE v_c INT;
  DECLARE v_r LONGTEXT DEFAULT '';
  WHILE v_i < v_n DO
    SET v_b = SUBSTRING(v_h, v_i, 2), v_c = CONV(v_b, 16, 10);
    IF v_c BETWEEN 48 AND 57 OR v_c BETWEEN 65 AND 90 OR v_c BETWEEN 97 AND 122 OR v_c IN (45, 46, 95, 126) THEN
      SET v_r = CONCAT(v_r, CHAR(v_c USING ascii));
    ELSE
      SET v_r = CONCAT(v_r, '%', v_b);
    END IF;
    SET v_i = v_i + 2;
  END WHILE;
  RETURN v_r;
END
-- ;;
DROP FUNCTION IF EXISTS mk_rk_receipt_name
-- ;;
-- Наименование позиции в чеке самозанятого («Мой налог»): до 128 знаков, без кавычек и спецсимволов
CREATE FUNCTION mk_rk_receipt_name(p_purpose VARCHAR(10), p_code VARCHAR(32)) RETURNS VARCHAR(128) CHARSET utf8mb4
  DETERMINISTIC NO SQL
  RETURN CASE
    WHEN p_purpose = 'topup'     THEN 'Пополнение баланса, аванс за услуги игры Волпень'
    WHEN p_code = 'extra2'       THEN 'Дополнительные 2 попытки на сегодня в игре Волпень'
    WHEN p_code = 'sub_month'    THEN 'Подписка Плюс на 30 дней в игре Волпень'
    WHEN p_code = 'sub_year'     THEN 'Подписка Плюс на 365 дней в игре Волпень'
    ELSE 'Услуги игры Волпень' END
-- ;;
DROP FUNCTION IF EXISTS mk_rk_receipt
-- ;;
-- Параметр Receipt (номенклатура для чека): минимизированный JSON одной позицией на всю сумму счёта, URL-кодированный.
-- В таком виде он идёт и в подпись (MerchantLogin:OutSum:InvId:Receipt:Пароль#1:Shp_…), и в поле счёта;
-- клиент при переходе на Robokassa кодирует значение ещё раз (URLSearchParams) — так и требуется по документации.
-- Самозанятый: tax = none, sno не передаём. Пополнение — аванс (advance/payment), товар — полный расчёт за услугу.
CREATE FUNCTION mk_rk_receipt(p_pay BIGINT UNSIGNED) RETURNS TEXT CHARSET utf8mb4
  READS SQL DATA
BEGIN
  DECLARE v_amount BIGINT;
  DECLARE v_purpose VARCHAR(10);
  DECLARE v_code VARCHAR(32);
  SELECT amount, purpose, product_code INTO v_amount, v_purpose, v_code FROM payments WHERE id = p_pay;
  RETURN mk_urlencode(CONCAT('{"items":[{"name":"', mk_rk_receipt_name(v_purpose, v_code),
    '","quantity":1,"sum":', mk_rub(v_amount),
    ',"payment_method":"', IF(v_purpose = 'topup', 'advance', 'full_payment'),
    '","payment_object":"', IF(v_purpose = 'topup', 'payment', 'service'),
    '","tax":"none"}]}'));
END
-- ;;
-- Счёт Robokassa. args.product (оплатить товар; с баланса берётся, что есть, картой — недостающее) или args.amount (₽, пополнение).
-- args.idem — ключ нажатия: повтор возвращает тот же счёт. Ответ: inv, amount, robokassa {url, params} — клиент уходит на оплату.
CREATE PROCEDURE mk_op_pay(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_code VARCHAR(32);
  DECLARE v_idem VARCHAR(80);
  DECLARE v_rub VARCHAR(40);
  DECLARE v_amount, v_price, v_bal BIGINT;
  DECLARE v_kind VARCHAR(16);
  DECLARE v_title VARCHAR(100);
  DECLARE v_purpose VARCHAR(10);
  DECLARE v_test TINYINT;
  DECLARE v_pay BIGINT UNSIGNED;
  DECLARE v_login, v_pass1 VARCHAR(255);
  DECLARE v_out, v_sig VARCHAR(255);
  DECLARE v_receipt TEXT;
  DECLARE v_status VARCHAR(10);
  DECLARE v_today DATE;
  DECLARE v_params, v_pj JSON;
  DECLARE v_nf TINYINT DEFAULT 0;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_nf = 1;

  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  IF mk_payments_ready() = 0 THEN CALL mk_fail('payments_soon'); END IF;
  SET v_code = LEFT(mk_jstr(p_req, '$.args.product'), 32);
  SET v_idem = NULLIF(LEFT(REGEXP_REPLACE(COALESCE(mk_jstr(p_req, '$.args.idem'), ''), '[^A-Za-z0-9_-]', ''), 40), '');
  SET v_test = mk_setting('rk_test') = '1';

  START TRANSACTION;
  CALL mk_lock_user(v_uid);
  -- тот же ключ нажатия — тот же счёт, пока он не оплачен и не просрочен
  IF v_idem IS NOT NULL THEN
    SET v_nf = 0;
    SELECT id, status INTO v_pay, v_status FROM payments WHERE user_id = v_uid AND idem_key = v_idem;
    IF v_nf = 0 AND v_status <> 'new' THEN CALL mk_fail('pay_used'); END IF;
    IF v_nf = 1 THEN SET v_pay = NULL; END IF;
  END IF;

  IF v_pay IS NULL THEN
    IF v_code IS NOT NULL THEN
      SET v_nf = 0;
      SELECT kind, price, title INTO v_kind, v_price, v_title FROM products WHERE code = v_code AND active = 1;
      IF v_nf = 1 THEN CALL mk_fail('bad_product'); END IF;
      IF v_kind = 'extra' THEN                       -- расширение сегодня уже есть — не берём деньги
        SET v_today = mk_local_day((SELECT tz FROM users WHERE id = v_uid));
        IF COALESCE((SELECT extra FROM attempt_days WHERE user_id = v_uid AND day = v_today), 0) > 0 THEN
          CALL mk_fail('already_extended');
        END IF;
      END IF;
      SET v_bal = mk_wallet_balance(v_uid);
      IF v_bal >= v_price THEN CALL mk_fail('use_balance'); END IF;
      SET v_amount = v_price - v_bal, v_purpose = 'product';
    ELSE
      SET v_rub = mk_jstr(p_req, '$.args.amount');
      IF v_rub IS NULL OR v_rub NOT REGEXP '^[0-9]{1,7}$' THEN CALL mk_fail('bad_amount'); END IF;
      SET v_amount = CAST(v_rub AS UNSIGNED) * 100;
      IF v_amount < CAST(mk_setting('topup_min') AS UNSIGNED) OR v_amount > CAST(mk_setting('topup_max') AS UNSIGNED) THEN
        CALL mk_fail('bad_amount');
      END IF;
      SET v_purpose = 'topup', v_title = 'Пополнение баланса в игре «Волпень»', v_code = NULL;
    END IF;
    INSERT INTO payments (user_id, amount, purpose, product_code, description, is_test, idem_key, expires_at)
    VALUES (v_uid, v_amount, v_purpose, v_code, v_title, v_test, v_idem,
            UTC_TIMESTAMP(3) + INTERVAL CAST(mk_setting('payment_ttl_hours') AS UNSIGNED) HOUR);
    SET v_pay = LAST_INSERT_ID();
  END IF;
  COMMIT;

  SELECT amount, description, is_test INTO v_amount, v_title, v_test FROM payments WHERE id = v_pay;
  SET v_login = mk_secret('rk_login');
  SET v_pass1 = mk_secret(IF(v_test = 1, 'rk_test_pass1', 'rk_pass1'));
  IF v_pass1 IS NULL THEN CALL mk_fail('payments_soon'); END IF;
  SET v_out = mk_rub(v_amount);
  SET v_receipt = mk_rk_receipt(v_pay);
  -- подпись: MerchantLogin:OutSum:InvId:Receipt:Пароль#1:Shp_uid=… (Shp_-параметры по алфавиту)
  SET v_sig = mk_rk_hash(CONCAT(v_login, ':', v_out, ':', v_pay, ':', v_receipt, ':', v_pass1, ':Shp_uid=', v_uid));
  SET v_params = JSON_OBJECT('MerchantLogin', v_login, 'OutSum', v_out, 'InvId', CAST(v_pay AS CHAR),
                             'Description', v_title, 'SignatureValue', v_sig, 'Shp_uid', CAST(v_uid AS CHAR),
                             'Receipt', v_receipt, 'Culture', 'ru', 'Encoding', 'utf-8');
  IF v_test = 1 THEN SET v_params = JSON_SET(v_params, '$.IsTest', '1'); END IF;
  CALL mk_payment_json(v_pay, v_pj);
  SET p_resp = JSON_OBJECT('payment', v_pj,
                           'robokassa', JSON_OBJECT('url', 'https://auth.robokassa.ru/Merchant/Index.aspx', 'params', v_params));
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_pay_status
-- ;;
-- Статус счёта (после возврата со страницы Robokassa приложение опрашивает, пока не станет paid)
CREATE PROCEDURE mk_op_pay_status(IN p_req JSON, OUT p_resp JSON)
  READS SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_inv BIGINT UNSIGNED;
  DECLARE v_pj, v_me JSON;
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  SET v_inv = CAST(REGEXP_REPLACE(COALESCE(mk_jstr(p_req, '$.args.inv'), '0'), '[^0-9]', '') AS UNSIGNED);
  IF NOT EXISTS (SELECT 1 FROM payments WHERE id = v_inv AND user_id = v_uid) THEN CALL mk_fail('not_found'); END IF;
  CALL mk_payment_json(v_inv, v_pj);
  CALL mk_me(v_uid, v_me);
  SET p_resp = JSON_OBJECT('payment', v_pj, 'me', v_me);
END
-- ;;
DROP PROCEDURE IF EXISTS mk_op_sub_renew
-- ;;
-- Галочка «продлевать подписку с баланса»: args.on = true/false
CREATE PROCEDURE mk_op_sub_renew(IN p_req JSON, OUT p_resp JSON)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid BIGINT UNSIGNED;
  DECLARE v_me JSON;
  CALL mk_auth(mk_jstr(p_req, '$.token'), v_uid);
  UPDATE subscriptions SET renew_from_wallet = COALESCE(JSON_EXTRACT(p_req, '$.args.on') = CAST('true' AS JSON), FALSE)
   WHERE user_id = v_uid AND status = 'active';
  IF ROW_COUNT() = 0 AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE user_id = v_uid AND status = 'active') THEN
    CALL mk_fail('no_subscription');
  END IF;
  CALL mk_me(v_uid, v_me);
  SET p_resp = JSON_OBJECT('me', v_me);
END
-- ;;

-- ===================== уведомление Robokassa (ResultURL) =====================
DROP PROCEDURE IF EXISTS mk_rk_result
-- ;;
-- Вход: base64 JSON полей формы Robokassa (OutSum, InvId, SignatureValue, Shp_uid, IsTest, Fee, …).
-- Выход: одна строка (status, body): 200 'OK<InvId>' — Robokassa больше не повторяет; 400 — отказ; 500 — повторит позже.
CREATE PROCEDURE mk_rk_result(IN p_b64 LONGTEXT)
  MODIFIES SQL DATA
BEGIN
  DECLARE v_raw LONGTEXT;
  DECLARE v_j JSON;
  DECLARE v_out, v_inv_s, v_sig, v_uid_s, v_test_s, v_fee_s VARCHAR(255);
  DECLARE v_inv, v_uid, v_pay_uid BIGINT UNSIGNED;
  DECLARE v_amount BIGINT;
  DECLARE v_status, v_purpose VARCHAR(10);
  DECLARE v_code VARCHAR(32);
  DECLARE v_is_test, v_n_test TINYINT;
  DECLARE v_pass2 VARCHAR(255);
  DECLARE v_rk, v_wallet BIGINT UNSIGNED;
  DECLARE v_note VARCHAR(40) DEFAULT NULL;
  DECLARE v_reason VARCHAR(40) DEFAULT NULL;
  DECLARE v_state CHAR(5);
  DECLARE v_msg TEXT;
  DECLARE v_nf TINYINT DEFAULT 0;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_nf = 1;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    ROLLBACK;
    INSERT INTO api_errors (op, sql_state, message) VALUES ('rk_result', v_state, LEFT(v_msg, 500));
    SELECT 500 AS status, 'error' AS body;
  END;

  SET v_raw = CONVERT(FROM_BASE64(p_b64) USING utf8mb4);
  IF v_raw IS NULL OR NOT JSON_VALID(v_raw) THEN SET v_reason = 'bad_request'; END IF;
  IF v_reason IS NULL THEN
    SET v_j = CAST(v_raw AS JSON);
    SET v_out = mk_jstr(v_j, '$.OutSum'), v_inv_s = mk_jstr(v_j, '$.InvId'), v_sig = LOWER(mk_jstr(v_j, '$.SignatureValue')),
        v_uid_s = mk_jstr(v_j, '$.Shp_uid'), v_test_s = mk_jstr(v_j, '$.IsTest'), v_fee_s = mk_jstr(v_j, '$.Fee');
    IF v_out IS NULL OR v_out NOT REGEXP '^[0-9]+(\\.[0-9]+)?$' OR v_inv_s IS NULL OR v_inv_s NOT REGEXP '^[0-9]{1,18}$'
       OR v_sig IS NULL OR v_uid_s IS NULL OR v_uid_s NOT REGEXP '^[0-9]{1,18}$' THEN
      SET v_reason = 'bad_request';
    END IF;
  END IF;
  IF v_reason IS NULL THEN
    SET v_inv = CAST(v_inv_s AS UNSIGNED), v_uid = CAST(v_uid_s AS UNSIGNED), v_n_test = COALESCE(v_test_s, '0') = '1';
    SET v_pay_uid = (SELECT user_id FROM payments WHERE id = v_inv);
    IF v_pay_uid IS NULL THEN SET v_reason = 'unknown_inv';
    ELSEIF v_pay_uid <> v_uid THEN SET v_reason = 'bad_uid'; END IF;
  END IF;

  IF v_reason IS NULL THEN
    START TRANSACTION;
    CALL mk_lock_user(v_uid);
    SELECT amount, status, purpose, product_code, is_test INTO v_amount, v_status, v_purpose, v_code, v_is_test
      FROM payments WHERE id = v_inv FOR UPDATE;
    SET v_pass2 = mk_secret(IF(v_is_test = 1, 'rk_test_pass2', 'rk_pass2'));
    -- тестовое уведомление по боевому счёту не принимаем: IsTest не входит в подпись ссылки,
    -- и боевой счёт можно было бы «оплатить» в тестовом режиме
    IF v_n_test = 1 AND v_is_test = 0 THEN SET v_reason = 'test_for_real';
    ELSEIF v_pass2 IS NULL THEN SET v_reason = 'no_secret';
    ELSEIF v_sig <> LOWER(mk_rk_hash(CONCAT(v_out, ':', v_inv_s, ':', v_pass2, ':Shp_uid=', v_uid_s))) THEN SET v_reason = 'bad_sign';
    ELSEIF ROUND(CAST(v_out AS DECIMAL(18,6)) * 100) <> v_amount THEN SET v_reason = 'bad_sum';
    END IF;

    IF v_reason IS NULL THEN
      UPDATE payments SET result_count = result_count + 1,
             raw_result = JSON_REMOVE(v_j, '$.SignatureValue', '$.EMail', '$.Email'),   -- e-mail плательщика не храним (политика)
             fee = IF(v_fee_s REGEXP '^[0-9]+(\\.[0-9]+)?$', ROUND(CAST(v_fee_s AS DECIMAL(18,6)) * 100), fee)
       WHERE id = v_inv;
      IF v_status IN ('new', 'expired') THEN      -- оплачен впервые (просроченный тоже принимаем: деньги-то пришли)
        UPDATE payments SET status = 'paid', paid_at = UTC_TIMESTAMP(3) WHERE id = v_inv;
        CALL mk_account_id(0, 'robokassa', v_rk);
        CALL mk_account_id(v_uid, 'wallet', v_wallet);
        CALL mk_post('topup', CONCAT('rk:', v_inv), v_uid, v_inv, NULL, 'Пополнение баланса', v_rk, v_wallet, v_amount, 'robokassa', NULL);
        IF v_purpose = 'product' THEN
          SAVEPOINT before_buy;
          BEGIN
            -- товар выдать нельзя (например, «+2» уже куплено с другого устройства) — деньги остаются на балансе
            DECLARE EXIT HANDLER FOR SQLSTATE '45000' BEGIN ROLLBACK TO SAVEPOINT before_buy; SET v_note = 'product_unavailable'; END;
            CALL mk_purchase(v_uid, v_code, CONCAT('rk-buy:', v_inv), v_inv, 'robokassa');
          END;
          IF v_note IS NOT NULL THEN UPDATE payments SET note = v_note WHERE id = v_inv; END IF;
        END IF;
      END IF;
      COMMIT;
    ELSE
      ROLLBACK;
    END IF;
  END IF;

  IF v_reason IS NULL THEN
    SELECT 200 AS status, CONCAT('OK', v_inv_s) AS body;
  ELSE
    INSERT INTO audit_log (actor, action, user_id, amount, reason, data)
    VALUES ('robokassa', 'rk_result_rejected', v_pay_uid, v_amount, v_reason,
            IF(v_j IS NULL, NULL, JSON_REMOVE(v_j, '$.SignatureValue', '$.EMail', '$.Email')));
    SELECT 400 AS status, CONCAT('bad request: ', v_reason) AS body;
  END IF;
END
-- ;;

-- ===================== расписание =====================
DROP PROCEDURE IF EXISTS mk_billing_tick
-- ;;
-- Раз в час: просроченные счета → expired; закончившиеся подписки → продление с баланса или окончание.
CREATE PROCEDURE mk_billing_tick()
  MODIFIES SQL DATA
BEGIN
  DECLARE v_sid, v_uid BIGINT UNSIGNED;
  DECLARE v_code VARCHAR(32);
  DECLARE v_ends DATETIME(3);
  DECLARE v_renew TINYINT;
  DECLARE v_price BIGINT;
  DECLARE v_days INT;
  DECLARE v_title VARCHAR(60);
  DECLARE v_wallet, v_rev BIGINT UNSIGNED;
  DECLARE v_renewed, v_ended INT DEFAULT 0;
  DECLARE v_done TINYINT DEFAULT 0;
  DECLARE cur CURSOR FOR
    SELECT id, user_id FROM subscriptions WHERE status = 'active' AND ends_at <= UTC_TIMESTAMP(3) ORDER BY ends_at LIMIT 500;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_done = 1;

  UPDATE payments SET status = 'expired' WHERE status = 'new' AND expires_at < UTC_TIMESTAMP(3);

  OPEN cur;
  rd: LOOP
    FETCH cur INTO v_sid, v_uid;
    IF v_done = 1 THEN LEAVE rd; END IF;
    SET v_code = NULL, v_ends = NULL, v_renew = 0, v_price = NULL, v_days = NULL, v_title = NULL;
    BEGIN
      DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; END;   -- сбой по одному игроку не мешает остальным
      START TRANSACTION;
      CALL mk_lock_user(v_uid);
      SELECT product_code, ends_at, renew_from_wallet INTO v_code, v_ends, v_renew FROM subscriptions WHERE id = v_sid FOR UPDATE;
      SELECT price, period_days, short_title INTO v_price, v_days, v_title FROM products WHERE code = v_code;
      IF v_ends <= UTC_TIMESTAMP(3) THEN
        IF v_renew = 1 AND v_price IS NOT NULL AND mk_wallet_balance(v_uid) >= v_price
           AND (SELECT active FROM products WHERE code = v_code) = 1 THEN
          CALL mk_account_id(v_uid, 'wallet', v_wallet);
          CALL mk_account_id(0, 'revenue', v_rev);
          CALL mk_post('renew', CONCAT('renew:', v_sid, ':', DATE_FORMAT(v_ends, '%Y%m%d%H%i')), v_uid, NULL, v_code, v_title,
                       v_wallet, v_rev, v_price, 'schedule', NULL);
          UPDATE subscriptions SET ends_at = GREATEST(ends_at, UTC_TIMESTAMP(3) - INTERVAL 1 DAY) + INTERVAL v_days DAY WHERE id = v_sid;
          SET v_renewed = v_renewed + 1;
        ELSE
          UPDATE subscriptions SET status = 'ended', ended_at = UTC_TIMESTAMP(3) WHERE id = v_sid;
          SET v_ended = v_ended + 1;
        END IF;
      END IF;
      COMMIT;
    END;
  END LOOP;
  CLOSE cur;
  IF v_renewed + v_ended > 0 THEN   -- событию MySQL нельзя возвращать таблицу — итог пишем в журнал
    INSERT INTO audit_log (actor, action, reason, data)
    VALUES ('schedule', 'billing_tick', NULL, JSON_OBJECT('renewed', v_renewed, 'ended', v_ended));
  END IF;
END
-- ;;
DROP EVENT IF EXISTS mk_billing_hourly
-- ;;
CREATE EVENT mk_billing_hourly
  ON SCHEDULE EVERY 1 HOUR STARTS (UTC_TIMESTAMP() + INTERVAL 5 MINUTE)
  COMMENT 'MK: просроченные счета, продление и окончание подписок'
  DO CALL mk_billing_tick()
-- ;;

-- ===================== администратор (через tools/dbq.sh) =====================
DROP PROCEDURE IF EXISTS mk_adjust
-- ;;
-- Ручная корректировка баланса: CALL mk_adjust('name@mail.ru' или '+7916…', 10000, 'компенсация за сбой 27.10', 'operator:dmitry');
-- Сумма в копейках, со знаком. Причина и автор обязательны.
CREATE PROCEDURE mk_adjust(IN p_who VARCHAR(254), IN p_amount BIGINT, IN p_reason VARCHAR(255), IN p_actor VARCHAR(64))
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid, v_wallet, v_adj BIGINT UNSIGNED;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;
  IF COALESCE(TRIM(p_reason), '') = '' OR COALESCE(TRIM(p_actor), '') = '' OR p_amount = 0 THEN CALL mk_fail('bad_request'); END IF;
  SET v_uid = (SELECT id FROM users WHERE email = LOWER(TRIM(p_who)) OR phone = TRIM(p_who) LIMIT 1);
  IF v_uid IS NULL THEN CALL mk_fail('not_found'); END IF;
  START TRANSACTION;
  CALL mk_lock_user(v_uid);
  CALL mk_account_id(v_uid, 'wallet', v_wallet);
  CALL mk_account_id(0, 'adjust', v_adj);
  IF p_amount > 0 THEN
    CALL mk_post('adjust', CONCAT('adj:', LOWER(HEX(RANDOM_BYTES(8)))), v_uid, NULL, NULL, 'Корректировка', v_adj, v_wallet, p_amount, p_actor, p_reason);
  ELSE
    CALL mk_post('adjust', CONCAT('adj:', LOWER(HEX(RANDOM_BYTES(8)))), v_uid, NULL, NULL, 'Корректировка', v_wallet, v_adj, -p_amount, p_actor, p_reason);
  END IF;
  INSERT INTO audit_log (actor, action, user_id, amount, reason) VALUES (p_actor, 'adjust', v_uid, p_amount, p_reason);
  COMMIT;
  SELECT mk_wallet_balance(v_uid) AS balance_after;
END
-- ;;
DROP PROCEDURE IF EXISTS mk_refund
-- ;;
-- Возврат по счёту (деньги вернули в кабинете Robokassa — здесь только учёт):
-- CALL mk_refund(1005, NULL, 'заявление от 27.10', 'operator:dmitry');  NULL = весь неизрасходованный остаток счёта.
-- Возвращаем не больше остатка на балансе и не больше суммы счёта за вычетом прежних возвратов.
CREATE PROCEDURE mk_refund(IN p_inv BIGINT UNSIGNED, IN p_amount BIGINT, IN p_reason VARCHAR(255), IN p_actor VARCHAR(64))
  MODIFIES SQL DATA
BEGIN
  DECLARE v_uid, v_wallet, v_rk BIGINT UNSIGNED;
  DECLARE v_paid, v_refunded, v_sum BIGINT;
  DECLARE v_status VARCHAR(10);
  DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;
  IF COALESCE(TRIM(p_reason), '') = '' OR COALESCE(TRIM(p_actor), '') = '' THEN CALL mk_fail('bad_request'); END IF;
  SET v_uid = (SELECT user_id FROM payments WHERE id = p_inv);
  IF v_uid IS NULL THEN CALL mk_fail('not_found'); END IF;
  START TRANSACTION;
  CALL mk_lock_user(v_uid);
  SELECT amount, refunded_amount, status INTO v_paid, v_refunded, v_status FROM payments WHERE id = p_inv FOR UPDATE;
  IF v_status NOT IN ('paid', 'refunded') THEN CALL mk_fail('not_paid'); END IF;
  SET v_sum = LEAST(COALESCE(p_amount, v_paid - v_refunded), v_paid - v_refunded, mk_wallet_balance(v_uid));
  IF v_sum <= 0 THEN CALL mk_fail('no_money'); END IF;
  CALL mk_account_id(v_uid, 'wallet', v_wallet);
  CALL mk_account_id(0, 'robokassa', v_rk);
  CALL mk_post('refund', CONCAT('refund:', p_inv, ':', v_refunded + v_sum), v_uid, p_inv, NULL, 'Возврат денег', v_wallet, v_rk, v_sum, p_actor, p_reason);
  UPDATE payments SET refunded_amount = refunded_amount + v_sum, status = IF(refunded_amount + v_sum >= amount, 'refunded', status) WHERE id = p_inv;
  INSERT INTO audit_log (actor, action, user_id, amount, reason, data) VALUES (p_actor, 'refund', v_uid, v_sum, p_reason, JSON_OBJECT('inv', p_inv));
  COMMIT;
  SELECT v_sum AS refunded, mk_wallet_balance(v_uid) AS balance_after;
END
-- ;;
DROP PROCEDURE IF EXISTS mk_check_ledger
-- ;;
-- Сверка учёта: баланс счёта = сумма проводок; сумма проводок каждой операции = 0. Пустой результат — всё сходится.
CREATE PROCEDURE mk_check_ledger()
  READS SQL DATA
BEGIN
  SELECT 'account' AS what, a.id, a.user_id, a.kind, a.balance, COALESCE(SUM(e.amount), 0) AS by_entries
    FROM accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
   GROUP BY a.id HAVING a.balance <> by_entries
  UNION ALL
  SELECT 'tx', t.id, t.user_id, t.kind, SUM(e.amount), COUNT(*)
    FROM ledger_tx t JOIN ledger_entries e ON e.tx_id = t.id
   GROUP BY t.id HAVING SUM(e.amount) <> 0 OR COUNT(*) <> 2;
END
