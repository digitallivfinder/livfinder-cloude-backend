-- =============================================================================
-- 0089_category_availability_site_mode.sql
--
-- Launch controls an admin can change without a deploy (2026-12-01).
--
--   categories.availability  live | coming_soon | off, read on the root category.
--                            live         normal everywhere.
--                            coming_soon  the website shows a "coming soon" page for the
--                                         category and none of its listings; sellers can still
--                                         prepare listings in the client portal.
--                            off          gone from the website and the client portal; admin
--                                         still sees it so it can be switched back on.
--   settings general.site_mode  live | coming_soon. In coming_soon the public website is one
--                            launch page; sign in, sign up, the client portal and admin stay open.
--
-- Safe to run more than once.
-- =============================================================================

SET @has_col := (SELECT COUNT(*) FROM information_schema.columns
                  WHERE table_schema = DATABASE() AND table_name = 'categories' AND column_name = 'availability');
SET @ddl := IF(@has_col = 0,
  "ALTER TABLE categories ADD COLUMN availability ENUM('live','coming_soon','off') NOT NULL DEFAULT 'live' AFTER status",
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

INSERT INTO settings (group_key, setting_key, value, value_type, label, description, is_public, is_secret)
SELECT 'general', 'site_mode', 'live', 'string', 'Website mode',
       'live or coming_soon. Coming soon shows one launch page; sign in, sign up and the portals stay open.', 1, 0
  FROM DUAL
 WHERE NOT EXISTS (SELECT 1 FROM settings WHERE group_key = 'general' AND setting_key = 'site_mode');

INSERT INTO schema_migrations (version, name) VALUES ('0089', 'category_availability_site_mode')
  ON DUPLICATE KEY UPDATE applied_at = applied_at;
