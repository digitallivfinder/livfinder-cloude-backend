-- =============================================================================
-- 0091_portal_roles.sql
--
-- Client portal roles (2026-12-05): a company's admin builds roles in a Goyzer-style editor,
-- per portal sidebar page and per category, and gives them to members. The layout and the
-- ready-made roles (Owner, Admin, Manager, Agent, Finance, Viewer, API Developer) live in the
-- API (livfinder-backend/src/modules/portal/portalPermissions.js); these tables hold a
-- company's custom roles and which role each member has.
--
--   account_roles              a company's custom roles.
--   account_role_permissions   one row per key a custom role holds.
--   account_members.portal_role       the ready-made role a member has (owner, admin, manager…).
--   account_members.account_role_id   or the custom role. With neither, the member keeps the
--                              ready-made role matching account_members.role, so every member
--                              works as before until someone changes their role.
--
-- The seven can_* flags on account_members stay: the API now fills them from the role's
-- permissions when it reads a member, and keeps them in step when a role changes.
--
-- Safe to run more than once.
-- =============================================================================

CREATE TABLE IF NOT EXISTS `account_roles` (
  `id`                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `public_id`          CHAR(26)        NOT NULL,
  `account_id`         BIGINT UNSIGNED NOT NULL,
  `name`               VARCHAR(120)    NOT NULL,
  `description`        VARCHAR(500)    NULL,
  `based_on`           VARCHAR(40)     NOT NULL DEFAULT 'viewer',
  `created_by_user_id` BIGINT UNSIGNED NULL,
  `updated_by_user_id` BIGINT UNSIGNED NULL,
  `created_at`         DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`         DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_account_roles_public` (`public_id`),
  UNIQUE KEY `uq_account_roles_name` (`account_id`, `name`),
  CONSTRAINT `fk_account_roles_account` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_account_roles_creator` FOREIGN KEY (`created_by_user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_account_roles_updater` FOREIGN KEY (`updated_by_user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `account_role_permissions` (
  `role_id`        BIGINT UNSIGNED NOT NULL,
  `permission_key` VARCHAR(160)    NOT NULL,
  `created_at`     DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`role_id`, `permission_key`),
  CONSTRAINT `fk_account_role_permissions_role` FOREIGN KEY (`role_id`) REFERENCES `account_roles` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @has_col := (SELECT COUNT(*) FROM information_schema.columns
                  WHERE table_schema = DATABASE() AND table_name = 'account_members' AND column_name = 'portal_role');
SET @ddl := IF(@has_col = 0,
  'ALTER TABLE account_members ADD COLUMN portal_role VARCHAR(40) NULL AFTER role',
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @has_col := (SELECT COUNT(*) FROM information_schema.columns
                  WHERE table_schema = DATABASE() AND table_name = 'account_members' AND column_name = 'account_role_id');
SET @ddl := IF(@has_col = 0,
  'ALTER TABLE account_members ADD COLUMN account_role_id BIGINT UNSIGNED NULL AFTER portal_role,
     ADD CONSTRAINT fk_account_members_account_role FOREIGN KEY (account_role_id) REFERENCES account_roles (id) ON DELETE SET NULL',
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

INSERT INTO schema_migrations (version, name) VALUES ('0091', 'portal_roles')
  ON DUPLICATE KEY UPDATE applied_at = applied_at;
