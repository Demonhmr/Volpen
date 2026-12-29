-- MK — вход по коду из письма (вместо SMS). Изменения схемы; процедуры — в 002_api.sql и 003_retention.sql.
-- Применение: tools/dbq.sh sql/006_email_login.sql  (можно повторно: каждое изменение проверяет, сделано ли оно)
-- Порядок с нуля: 001 → 004 → 005 → 006 → 007 → 008 → 002 → 003.

DROP PROCEDURE IF EXISTS mk_tmp_migrate_006
-- ;;
CREATE PROCEDURE mk_tmp_migrate_006()
BEGIN
  -- users: e-mail — логин; телефон остаётся только у старых аккаунтов
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'email') THEN
    ALTER TABLE users ADD COLUMN email VARCHAR(254) NULL AFTER phone, ADD UNIQUE KEY uq_users_email (email);
  END IF;
  IF (SELECT IS_NULLABLE FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'phone') = 'NO' THEN
    ALTER TABLE users MODIFY phone VARCHAR(16) NULL;
  END IF;
  -- журнал попыток входа: ключ — e-mail или телефон
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'login_attempts' AND COLUMN_NAME = 'email') THEN
    ALTER TABLE login_attempts ADD COLUMN email VARCHAR(254) NULL AFTER phone, ADD KEY ix_la_email (email, created_at);
  END IF;
END
-- ;;
CALL mk_tmp_migrate_006()
-- ;;
DROP PROCEDURE mk_tmp_migrate_006
-- ;;
CREATE TABLE IF NOT EXISTS login_codes (              -- коды из писем; сам код не храним, только SHA-256(email:код)
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  email      VARCHAR(254) NOT NULL,
  code_hash  BINARY(32)   NOT NULL,
  ip         VARCHAR(45)  NULL,
  created_at DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  expires_at DATETIME(3)  NOT NULL,
  used_at    DATETIME(3)  NULL,
  KEY ix_lc_email (email, created_at),
  KEY ix_lc_ip (ip, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
-- ;;
INSERT IGNORE INTO settings (k, v, note) VALUES
  ('phone_login',     '1',            '1 = старый вход по телефону и login_code ещё работает (для приложения до v1.3). Выключить после выкладки v1.3'),
  ('code_ttl_min',    '10',           'Сколько минут действует код из письма'),
  ('test_email_domain', 'test.invalid', 'Адреса в этом домене не получают писем, код для них — login_code (для автотестов)')
-- ;;
UPDATE settings SET note = 'Код для старого входа по телефону (пока phone_login=1) и для адресов test_email_domain' WHERE k = 'login_code'
