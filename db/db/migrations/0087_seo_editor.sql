-- =============================================================================
-- 0087_seo_editor.sql
--
-- SEO plan (docs/plans/seo-full-plan-2026-11-25.md), phases 9 and 6.
--
--   posts.seo_keywords   Per-article keywords (comma separated) for the magazine.
--   posts.faq            Optional FAQ block on an article: [{ "question": "", "answer": "" }],
--                        shown under the story and given FAQPage structured data.
--
--   seo_page_overrides   Admin "SEO → Pages": hand-written SEO for one public URL (a category,
--                        a location or brand hub, a directory, a static page). Every column is
--                        optional; an empty one keeps the generated value. Keyed by path, without
--                        the query string or a trailing slash ("/real-estate/uae/dubai").
--
-- posts.og_image_url, posts.canonical_url and posts.is_indexable already exist (0011).
--
-- Safe to run more than once.
-- =============================================================================

SET @has_keywords := (SELECT COUNT(*) FROM information_schema.columns
                       WHERE table_schema = DATABASE() AND table_name = 'posts' AND column_name = 'seo_keywords');
SET @ddl := IF(@has_keywords = 0,
  'ALTER TABLE posts
     ADD COLUMN seo_keywords VARCHAR(500) NULL AFTER seo_description,
     ADD COLUMN faq JSON NULL AFTER structured_data',
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS seo_page_overrides (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  path               VARCHAR(500)    NOT NULL,
  title              VARCHAR(255)    NULL,
  description        VARCHAR(500)    NULL,
  h1                 VARCHAR(255)    NULL,
  keywords           VARCHAR(500)    NULL,
  og_image_url       VARCHAR(700)    NULL,
  intro_html         TEXT            NULL,
  faq                JSON            NULL,
  -- 1 keeps the page out of search engines (and out of the sitemaps); 0 = no change.
  noindex            TINYINT(1)      NOT NULL DEFAULT 0,
  is_active          TINYINT(1)      NOT NULL DEFAULT 1,
  updated_by_user_id BIGINT UNSIGNED NULL,
  created_at         DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at         DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_seo_page_overrides_path (path),
  KEY ix_seo_page_overrides_active (is_active, noindex),
  CONSTRAINT fk_seo_page_overrides_user FOREIGN KEY (updated_by_user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci ROW_FORMAT=DYNAMIC;

INSERT INTO schema_migrations (version, name) VALUES ('0087', 'seo_editor')
  ON DUPLICATE KEY UPDATE applied_at = applied_at;
