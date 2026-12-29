-- MK (игра «Волпень») — схема БД, этап 2–3: деньги, Robokassa, подписка.
-- Применение: tools/dbq.sh sql/004_billing_schema.sql   (можно повторно)
-- Суммы — в копейках (BIGINT). Время — UTC.
--
-- Учёт двойной записью: каждая операция (ledger_tx) = две проводки (ledger_entries) с суммой 0.
--   Системные счета (user_id = 0): robokassa — откуда приходят деньги (его баланс отрицательный = сколько получено),
--   revenue — выручка, adjust — ручные корректировки. У игрока — счёт wallet (кошелёк), баланс не бывает < 0.
-- Журнал не правим: ошибку исправляем встречной операцией.

CREATE TABLE IF NOT EXISTS secrets (                  -- пароли Robokassa; клиенту и в ответы API не попадают
  k          VARCHAR(64)  NOT NULL PRIMARY KEY,
  v          VARCHAR(255) NOT NULL,
  updated_at DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
INSERT IGNORE INTO settings (k, v, note) VALUES
  ('rk_test',           '1',      '1 = счета Robokassa создаются в тестовом режиме (IsTest=1), деньги не списываются'),
  ('rk_hash',           'sha256', 'Алгоритм подписи Robokassa: sha256 или md5 (как в технических настройках магазина)'),
  ('topup_min',         '5000',   'Минимальное пополнение, копеек'),
  ('topup_max',         '1500000','Максимальное пополнение за раз, копеек'),
  ('payment_ttl_hours', '24',     'Через сколько часов неоплаченный счёт помечается expired'),
  ('sub_remind_days',   '3',      'За сколько дней до конца подписки показывать напоминание')
-- ;;
CREATE TABLE IF NOT EXISTS products (
  code         VARCHAR(32)  NOT NULL PRIMARY KEY,
  title        VARCHAR(100) NOT NULL,                  -- это же наименование уходит в Robokassa (Description, чек)
  short_title  VARCHAR(60)  NOT NULL,
  kind         ENUM('extra','subscription') NOT NULL,
  price        BIGINT       NOT NULL,                  -- копейки
  grants       JSON         NOT NULL,                  -- {"extra_attempts":2} | {"daily_attempts":6}
  period_days  INT          NULL,                      -- для подписки
  active       TINYINT(1)   NOT NULL DEFAULT 1,
  sort         INT          NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
INSERT INTO products (code, title, short_title, kind, price, grants, period_days, active, sort) VALUES
  ('extra2',    'Ещё 2 попытки на сегодня в игре «Волпень»',     '+2 попытки на сегодня', 'extra',        9900,   '{"extra_attempts": 2}', NULL, 1, 10),
  ('sub_month', 'Подписка «Плюс» на 30 дней в игре «Волпень»',  'Подписка «Плюс», 30 дней',  'subscription', 29900,  '{"daily_attempts": 6}', 30,   1, 20),
  ('sub_year',  'Подписка «Плюс» на 365 дней в игре «Волпень»', 'Подписка «Плюс», 365 дней', 'subscription', 199000, '{"daily_attempts": 6}', 365,  1, 30)
ON DUPLICATE KEY UPDATE title = VALUES(title), short_title = VALUES(short_title), kind = VALUES(kind), price = VALUES(price),
  grants = VALUES(grants), period_days = VALUES(period_days), active = VALUES(active), sort = VALUES(sort)
-- ;;
CREATE TABLE IF NOT EXISTS accounts (
  id       BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id  BIGINT UNSIGNED NOT NULL DEFAULT 0,         -- 0 = системный счёт
  kind     ENUM('wallet','robokassa','revenue','adjust') NOT NULL,
  balance  BIGINT NOT NULL DEFAULT 0,                  -- копия суммы проводок (сверяет mk_check_ledger)
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY uq_accounts_owner (user_id, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
INSERT IGNORE INTO accounts (user_id, kind) VALUES (0, 'robokassa'), (0, 'revenue'), (0, 'adjust')
-- ;;
CREATE TABLE IF NOT EXISTS payments (                 -- счета Robokassa; id = InvId
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id      BIGINT UNSIGNED NOT NULL,
  amount       BIGINT       NOT NULL,                  -- копейки, OutSum
  purpose      ENUM('topup','product') NOT NULL,
  product_code VARCHAR(32)  NULL,
  description  VARCHAR(100) NOT NULL,
  status       ENUM('new','paid','expired','refunded') NOT NULL DEFAULT 'new',
  is_test      TINYINT(1)   NOT NULL,
  idem_key     VARCHAR(80)  NULL,                      -- повторное нажатие «Оплатить» не создаёт второй счёт
  note         VARCHAR(40)  NULL,                      -- product_unavailable: деньги зачислены на баланс, товар не выдан
  fee          BIGINT       NULL,                      -- комиссия Robokassa, если пришла в уведомлении
  raw_result   JSON         NULL,                      -- последнее уведомление ResultURL (без подписи)
  result_count INT          NOT NULL DEFAULT 0,
  created_at   DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  expires_at   DATETIME(3)  NOT NULL,
  paid_at      DATETIME(3)  NULL,
  refunded_amount BIGINT    NOT NULL DEFAULT 0,
  UNIQUE KEY uq_payments_idem (user_id, idem_key),
  KEY ix_payments_user (user_id, created_at),
  KEY ix_payments_status (status, expires_at),
  CONSTRAINT fk_payments_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB AUTO_INCREMENT=1001 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS ledger_tx (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind         ENUM('topup','purchase','renew','refund','adjust') NOT NULL,
  idem_key     VARCHAR(80)  NOT NULL,                  -- повтор операции не проводит её второй раз
  user_id      BIGINT UNSIGNED NULL,
  payment_id   BIGINT UNSIGNED NULL,
  product_code VARCHAR(32)  NULL,
  amount       BIGINT       NOT NULL,                  -- > 0
  title        VARCHAR(100) NOT NULL,                  -- для истории в приложении
  created_by   VARCHAR(64)  NOT NULL,                  -- api / robokassa / schedule / operator:<кто>
  comment      VARCHAR(255) NULL,
  created_at   DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY uq_ledger_idem (idem_key),
  KEY ix_ledger_user (user_id, created_at),
  KEY ix_ledger_payment (payment_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS ledger_entries (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  tx_id         BIGINT UNSIGNED NOT NULL,
  account_id    BIGINT UNSIGNED NOT NULL,
  amount        BIGINT NOT NULL,                       -- ±, сумма двух проводок операции = 0
  balance_after BIGINT NOT NULL,
  KEY ix_le_tx (tx_id),
  KEY ix_le_account (account_id, id),
  CONSTRAINT fk_le_tx FOREIGN KEY (tx_id) REFERENCES ledger_tx (id),
  CONSTRAINT fk_le_account FOREIGN KEY (account_id) REFERENCES accounts (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS subscriptions (            -- у игрока одна строка; продление сдвигает ends_at
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id           BIGINT UNSIGNED NOT NULL,
  product_code      VARCHAR(32) NOT NULL,              -- последний купленный период (для продления с баланса)
  starts_at         DATETIME(3) NOT NULL,
  ends_at           DATETIME(3) NOT NULL,
  renew_from_wallet TINYINT(1)  NOT NULL DEFAULT 1,
  status            ENUM('active','ended') NOT NULL DEFAULT 'active',
  ended_at          DATETIME(3) NULL,
  created_at        DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY uq_sub_user (user_id),
  KEY ix_sub_due (status, ends_at),
  CONSTRAINT fk_sub_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
