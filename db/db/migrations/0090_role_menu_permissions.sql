-- =============================================================================
-- 0090_role_menu_permissions.sql
--
-- Admin permissions by sidebar menu (2026-12-05).
--
-- The role editor now sets permissions per sidebar page, and per category for the category
-- menus: `cars:listings:listings:edit` is its own permission, apart from
-- `yachts:listings:listings:edit`. The layout lives in the API
-- (livfinder-backend/src/modules/admin/menuPermissions.js); this table holds which keys a
-- role was given.
--
--   role_menu_permissions   one row per key a role holds.
--   roles.menu_permissions_at  set when a role is saved with menu permissions. Until then the
--                           role keeps reading its `role_permissions` and `role_scopes` rows, so
--                           every role works as before until someone saves it again.
--
-- Safe to run more than once.
-- =============================================================================

CREATE TABLE IF NOT EXISTS `role_menu_permissions` (
  `role_id`        INT UNSIGNED NOT NULL,
  `permission_key` VARCHAR(160) NOT NULL,
  `created_at`     DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`role_id`, `permission_key`),
  CONSTRAINT `fk_role_menu_permissions_role` FOREIGN KEY (`role_id`) REFERENCES `roles` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @has_col := (SELECT COUNT(*) FROM information_schema.columns
                  WHERE table_schema = DATABASE() AND table_name = 'roles' AND column_name = 'menu_permissions_at');
SET @ddl := IF(@has_col = 0,
  'ALTER TABLE roles ADD COLUMN menu_permissions_at DATETIME(3) NULL AFTER sort_order',
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

INSERT INTO schema_migrations (version, name) VALUES ('0090', 'role_menu_permissions')
  ON DUPLICATE KEY UPDATE applied_at = applied_at;
