-- =============================================================================
-- 0092_country_groups.sql
--
-- Nearby countries for the homepage hero (docs/plans/2026-12-03-hero-by-visitor-location.md).
-- The hero shows featured listings in the visitor's city, state, country, then NEARBY
-- countries, then the rest of their UN subregion, then anywhere. "Nearby" is a group the admin
-- edits (Locations → Country groups), not a distance: by distance Iran is near the UAE.
--
--   country_groups          a named group (GCC, Levant, DACH …).
--   country_group_members   its countries (country-level rows of `locations`).
--
-- A country's nearby countries are the other members of every group it belongs to.
-- Seeded with common groups; the admin can change them. Safe to run more than once.
-- =============================================================================

CREATE TABLE IF NOT EXISTS `country_groups` (
  `id`          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `name`        VARCHAR(120)    NOT NULL,
  `sort_order`  INT             NOT NULL DEFAULT 0,
  `created_at`  DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`  DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_country_groups_name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `country_group_members` (
  `group_id`            BIGINT UNSIGNED NOT NULL,
  `country_location_id` BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (`group_id`, `country_location_id`),
  KEY `ix_country_group_members_country` (`country_location_id`),
  CONSTRAINT `fk_country_group_members_group` FOREIGN KEY (`group_id`) REFERENCES `country_groups` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_country_group_members_country` FOREIGN KEY (`country_location_id`) REFERENCES `locations` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO country_groups (name, sort_order) VALUES
  ('GCC', 10), ('Levant', 20), ('North Africa', 30), ('British Isles', 40), ('Benelux', 50),
  ('DACH', 60), ('France and Monaco', 70), ('Iberia', 80), ('Italy and Malta', 90),
  ('Nordics', 100), ('North America', 110), ('South Asia', 120), ('Australia and New Zealand', 130);

-- Only on a fresh install of the groups: a re-run never re-adds a country the admin removed.
INSERT IGNORE INTO country_group_members (group_id, country_location_id)
SELECT g.id, p.location_id
  FROM (
    SELECT 'GCC' AS grp, 'AE' AS iso UNION ALL SELECT 'GCC', 'SA' UNION ALL SELECT 'GCC', 'QA'
    UNION ALL SELECT 'GCC', 'BH' UNION ALL SELECT 'GCC', 'KW' UNION ALL SELECT 'GCC', 'OM'
    UNION ALL SELECT 'Levant', 'JO' UNION ALL SELECT 'Levant', 'LB' UNION ALL SELECT 'Levant', 'SY'
    UNION ALL SELECT 'Levant', 'PS' UNION ALL SELECT 'Levant', 'IQ' UNION ALL SELECT 'Levant', 'EG'
    UNION ALL SELECT 'North Africa', 'EG' UNION ALL SELECT 'North Africa', 'LY' UNION ALL SELECT 'North Africa', 'TN'
    UNION ALL SELECT 'North Africa', 'DZ' UNION ALL SELECT 'North Africa', 'MA'
    UNION ALL SELECT 'British Isles', 'GB' UNION ALL SELECT 'British Isles', 'IE'
    UNION ALL SELECT 'Benelux', 'BE' UNION ALL SELECT 'Benelux', 'NL' UNION ALL SELECT 'Benelux', 'LU'
    UNION ALL SELECT 'DACH', 'DE' UNION ALL SELECT 'DACH', 'AT' UNION ALL SELECT 'DACH', 'CH' UNION ALL SELECT 'DACH', 'LI'
    UNION ALL SELECT 'France and Monaco', 'FR' UNION ALL SELECT 'France and Monaco', 'MC'
    UNION ALL SELECT 'Iberia', 'ES' UNION ALL SELECT 'Iberia', 'PT' UNION ALL SELECT 'Iberia', 'AD' UNION ALL SELECT 'Iberia', 'GI'
    UNION ALL SELECT 'Italy and Malta', 'IT' UNION ALL SELECT 'Italy and Malta', 'MT'
    UNION ALL SELECT 'Italy and Malta', 'SM' UNION ALL SELECT 'Italy and Malta', 'VA'
    UNION ALL SELECT 'Nordics', 'SE' UNION ALL SELECT 'Nordics', 'NO' UNION ALL SELECT 'Nordics', 'DK'
    UNION ALL SELECT 'Nordics', 'FI' UNION ALL SELECT 'Nordics', 'IS'
    UNION ALL SELECT 'North America', 'US' UNION ALL SELECT 'North America', 'CA' UNION ALL SELECT 'North America', 'MX'
    UNION ALL SELECT 'South Asia', 'IN' UNION ALL SELECT 'South Asia', 'PK' UNION ALL SELECT 'South Asia', 'BD'
    UNION ALL SELECT 'South Asia', 'LK' UNION ALL SELECT 'South Asia', 'NP' UNION ALL SELECT 'South Asia', 'MV'
    UNION ALL SELECT 'Australia and New Zealand', 'AU' UNION ALL SELECT 'Australia and New Zealand', 'NZ'
  ) seed
  JOIN country_groups g ON g.name = seed.grp
  JOIN location_country_profiles p ON p.iso2 = seed.iso
 WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0092');

INSERT INTO schema_migrations (version, name) VALUES ('0092', 'country_groups')
  ON DUPLICATE KEY UPDATE applied_at = applied_at;
