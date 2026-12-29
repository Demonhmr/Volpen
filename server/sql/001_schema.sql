-- MK (игра «Волпень») — схема БД, этап 1: вход, игра, дневник.
-- Применение: tools/dbq.sh sql/001_schema.sql   (операторы разделены строкой "-- ;;")
-- Все даты-время — UTC (DATETIME(3), UTC_TIMESTAMP). «День игры» — DATE по часовому поясу игрока.
-- Таблицы денег (accounts, ledger_*, payments, products, subscriptions) — этап 2.

ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS settings (
  k      VARCHAR(64)  NOT NULL PRIMARY KEY,
  v      VARCHAR(255) NOT NULL,
  note   VARCHAR(255) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
INSERT IGNORE INTO settings (k, v, note) VALUES
  ('login_code',      '1234',          'Единый код входа, пока нет SMS'),
  ('base_attempts',   '3',             'Бесплатных попыток в день'),
  ('extra_attempts',  '2',             'Сколько даёт расширение лимита'),
  ('bonus_attempts',  '1',             'Подарок за друга (раз в день)'),
  ('session_days',    '90',            'Срок жизни токена, продлевается при использовании'),
  ('default_tz',      'Europe/Moscow', 'Пояс, если клиент прислал неизвестный'),
  ('test_purchases',  '1',             '1 = «+2 попытки» выдаются бесплатно (до подключения Robokassa)'),
  ('deck_version',    '',              'Версия колоды из predictions.json при последней синхронизации')
-- ;;
CREATE TABLE IF NOT EXISTS users (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  phone           VARCHAR(16)  NOT NULL,                 -- E.164: +79161234567
  name            VARCHAR(60)  NOT NULL,
  tz              VARCHAR(64)  NOT NULL DEFAULT 'Europe/Moscow',
  tz_changed_at   DATETIME(3)  NULL,
  ref_code        CHAR(6)      NOT NULL,
  invited_by      BIGINT UNSIGNED NULL,
  consent_version VARCHAR(20)  NULL,
  consent_at      DATETIME(3)  NULL,
  status          ENUM('active','blocked') NOT NULL DEFAULT 'active',
  best_streak     INT UNSIGNED NOT NULL DEFAULT 0,
  onboarded_at    DATETIME(3)  NULL,
  birth_date      DATE         NULL,                     -- только для 18+ (младше не сохраняем)
  gender          ENUM('f','m') NULL,
  country         VARCHAR(40)  NULL,
  adult_at        DATETIME(3)  NULL,                     -- когда подтвердил 18+
  created_at      DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  last_seen_at    DATETIME(3)  NULL,
  UNIQUE KEY uq_users_phone (phone),
  UNIQUE KEY uq_users_ref (ref_code),
  KEY ix_users_invited_by (invited_by),
  CONSTRAINT fk_users_invited_by FOREIGN KEY (invited_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS sessions (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  token_hash   BINARY(32)   NOT NULL,                    -- SHA-256 токена; сам токен не храним
  user_id      BIGINT UNSIGNED NOT NULL,
  user_agent   VARCHAR(255) NULL,
  ip           VARCHAR(45)  NULL,
  created_at   DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  last_seen_at DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  expires_at   DATETIME(3)  NOT NULL,
  revoked_at   DATETIME(3)  NULL,
  UNIQUE KEY uq_sessions_hash (token_hash),
  KEY ix_sessions_user (user_id),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS login_attempts (           -- защита от перебора кода, пока нет Redis
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  phone      VARCHAR(16) NULL,
  ip         VARCHAR(45) NULL,
  ok         TINYINT(1)  NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  KEY ix_la_phone (phone, created_at),
  KEY ix_la_ip (ip, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS elements (
  id         VARCHAR(20)  NOT NULL PRIMARY KEY,
  name       VARCHAR(40)  NOT NULL,
  theme      VARCHAR(200) NULL,
  image      VARCHAR(120) NULL,
  sort       INT          NOT NULL DEFAULT 0,
  active     TINYINT(1)   NOT NULL DEFAULT 1,
  grant_code VARCHAR(32)  NULL                          -- NULL = доступна всем; иначе нужно право (позже «love»)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS cards (
  id         VARCHAR(40)  NOT NULL PRIMARY KEY,         -- id из predictions.json, на него ссылается дневник
  element_id VARCHAR(20)  NOT NULL,
  text       VARCHAR(500) NOT NULL,
  detail     VARCHAR(500) NOT NULL DEFAULT '',
  sort       INT          NOT NULL DEFAULT 0,
  active     TINYINT(1)   NOT NULL DEFAULT 1,
  updated_at DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  KEY ix_cards_element (element_id),
  CONSTRAINT fk_cards_element FOREIGN KEY (element_id) REFERENCES elements (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS attempt_days (             -- попытки игрока за его местный день
  user_id      BIGINT UNSIGNED NOT NULL,
  day          DATE        NOT NULL,
  used         TINYINT UNSIGNED NOT NULL DEFAULT 0,
  extra        TINYINT UNSIGNED NOT NULL DEFAULT 0,     -- купленное расширение (+2)
  bonus        TINYINT UNSIGNED NOT NULL DEFAULT 0,     -- подарок за друга (+1)
  bonus_reason ENUM('welcome','invite') NULL,
  PRIMARY KEY (user_id, day),
  CONSTRAINT fk_ad_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS deck_state (               -- карты текущего цикла колоды (без повторов)
  user_id BIGINT UNSIGNED NOT NULL,
  card_id VARCHAR(40) NOT NULL,
  seen_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (user_id, card_id),
  CONSTRAINT fk_ds_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS draws (                    -- дневник: копия текста карты на момент выпадения
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  uid          CHAR(16)     NOT NULL,
  user_id      BIGINT UNSIGNED NOT NULL,
  day          DATE         NOT NULL,                   -- местный день игрока
  card_id      VARCHAR(40)  NOT NULL,
  element_id   VARCHAR(20)  NOT NULL,
  element_name VARCHAR(40)  NOT NULL,
  image        VARCHAR(120) NULL,
  text         VARCHAR(500) NOT NULL,
  detail       VARCHAR(500) NOT NULL DEFAULT '',
  note         VARCHAR(500) NULL,
  note_at      DATETIME(3)  NULL,
  source       ENUM('base','extra','bonus') NOT NULL,
  created_at   DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  deleted_at   DATETIME(3)  NULL,                       -- удалено из дневника; для серии дней запись остаётся
  UNIQUE KEY uq_draws_uid (uid),
  KEY ix_draws_user_time (user_id, created_at),
  KEY ix_draws_user_day (user_id, day),
  CONSTRAINT fk_draws_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS referrals (
  invitee_id  BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  inviter_id  BIGINT UNSIGNED NOT NULL,
  created_at  DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  rewarded_at DATETIME(3) NULL,                         -- когда пригласивший получил +1 (если в тот день ещё не получал)
  KEY ix_ref_inviter (inviter_id),
  CONSTRAINT fk_ref_invitee FOREIGN KEY (invitee_id) REFERENCES users (id),
  CONSTRAINT fk_ref_inviter FOREIGN KEY (inviter_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS audit_log (                -- ручные и особые действия
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  actor      VARCHAR(64)  NOT NULL,
  action     VARCHAR(64)  NOT NULL,
  user_id    BIGINT UNSIGNED NULL,
  amount     BIGINT       NULL,
  reason     VARCHAR(255) NULL,
  data       JSON         NULL,
  created_at DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  KEY ix_audit_user (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
CREATE TABLE IF NOT EXISTS api_errors (               -- непредвиденные ошибки API (для разбора)
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  op         VARCHAR(32)  NULL,
  sql_state  CHAR(5)      NULL,
  errno      INT          NULL,
  message    VARCHAR(500) NULL,
  created_at DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
