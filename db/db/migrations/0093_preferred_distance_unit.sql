-- =============================================================================
-- 0093_preferred_distance_unit.sql
--
-- Car mileage in km or miles. The website shows it in, first, the signed-in person's own choice
-- (Account Settings, or the footer while signed in), then the visitor's choice on this device,
-- then the usual unit where they are right now: miles in countries marked imperial
-- (location_country_profiles.measurement_system: UK, US, Liberia, Myanmar), km everywhere else.
--
-- NULL means the person never chose, so the unit keeps following their location.
-- Mileage itself stays stored in km (listing_vehicle.mileage_km). Safe to run more than once.
-- =============================================================================

SET @has_col := (SELECT COUNT(*) FROM information_schema.COLUMNS
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'preferred_distance_unit');
SET @ddl := IF(@has_col = 0,
  'ALTER TABLE users ADD COLUMN preferred_distance_unit VARCHAR(4) NULL DEFAULT NULL AFTER preferred_area_unit',
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

INSERT INTO schema_migrations (version, name) VALUES ('0093', 'preferred_distance_unit')
  ON DUPLICATE KEY UPDATE applied_at = applied_at;
