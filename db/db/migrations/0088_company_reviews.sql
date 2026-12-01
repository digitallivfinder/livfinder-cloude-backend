-- =============================================================================
-- 0088_company_reviews.sql
--
-- Company reviews, end to end (2026-11-26).
--
--   reviews.organization_id  Filled for company reviews too (it was only set on agent reviews),
--                            so "this company's reviews" is one indexed column for the portal.
--   uq_reviews_author        One review per member per company or agent.
--   sp_refresh_entity_counters  A company's review_count / rating_avg now counts its own reviews
--                            plus its agents' — the same set its public profile lists and
--                            averages. Redefined from 0059 with only that block changed.
--
-- Safe to run more than once.
-- =============================================================================

UPDATE reviews SET organization_id = subject_id
 WHERE subject_type = 'organization' AND organization_id IS NULL;

SET @has_unique := (SELECT COUNT(*) FROM information_schema.statistics
                     WHERE table_schema = DATABASE() AND table_name = 'reviews' AND index_name = 'uq_reviews_author');
SET @dupes := (SELECT COUNT(*) FROM (SELECT 1 FROM reviews WHERE author_user_id IS NOT NULL AND deleted_at IS NULL
                GROUP BY author_user_id, subject_type, subject_id HAVING COUNT(*) > 1) d);
-- Seeded data may hold duplicates; the API enforces the rule either way, the index only when it can.
SET @ddl := IF(@has_unique = 0 AND @dupes = 0,
  'ALTER TABLE reviews ADD UNIQUE KEY uq_reviews_author (author_user_id, subject_type, subject_id)',
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

DELIMITER $$
DROP PROCEDURE IF EXISTS sp_refresh_entity_counters$$
CREATE PROCEDURE sp_refresh_entity_counters()
MODIFIES SQL DATA
BEGIN
  -- Traffic counters come from the analytics rollups, never from the raw event
  -- stream. There is no fact table for a page view, so the rollup *is* the
  -- source of truth for these — and it is subject to the rollup's retention.
  UPDATE listings l
    JOIN (
      SELECT listing_id,
             SUM(views)           AS views,
             SUM(unique_views)    AS unique_views,
             SUM(call_clicks)     AS call_clicks,
             SUM(whatsapp_clicks) AS whatsapp_clicks,
             SUM(shares)          AS shares
        FROM listing_daily_stats
       GROUP BY listing_id
    ) s ON s.listing_id = l.id
     SET l.updated_at = l.updated_at,
         l.view_count           = s.views,
         l.unique_view_count    = s.unique_views,
         l.call_click_count     = s.call_clicks,
         l.whatsapp_click_count = s.whatsapp_clicks,
         l.share_count          = s.shares;

  -- Counters that DO have a fact table are derived from it, not from the
  -- rollup. `inquiries` and `favourites` are permanent rows; the daily rollups
  -- are pruned on a retention schedule. Reading the counter from the rollup
  -- would silently undercount every listing older than that retention — which
  -- is precisely the "count disagrees with the rows behind it" defect this
  -- schema is trying to make impossible.
  UPDATE listings l
    LEFT JOIN (
      SELECT listing_id, COUNT(*) c
        FROM inquiries
       WHERE deleted_at IS NULL AND listing_id IS NOT NULL
       GROUP BY listing_id
    ) i ON i.listing_id = l.id
     SET l.updated_at = l.updated_at,
         l.inquiry_count = COALESCE(i.c, 0);

  UPDATE listings l
    LEFT JOIN (SELECT listing_id, COUNT(*) c FROM favourites GROUP BY listing_id) f
      ON f.listing_id = l.id
     SET l.updated_at = l.updated_at,
         l.favourite_count = COALESCE(f.c, 0);

  -- Agent rollups.
  UPDATE agents a
    LEFT JOIN (
      SELECT agent_id, COUNT(*) total, SUM(status = 'active') active
        FROM listings WHERE deleted_at IS NULL GROUP BY agent_id
    ) l ON l.agent_id = a.id
     SET a.listing_count        = COALESCE(l.total, 0),
         a.active_listing_count = COALESCE(l.active, 0);

  UPDATE agents a
    LEFT JOIN (
      SELECT subject_id, COUNT(*) c, AVG(rating) avg_rating
        FROM reviews
       WHERE subject_type = 'agent' AND status = 'published' AND deleted_at IS NULL
       GROUP BY subject_id
    ) r ON r.subject_id = a.id
     SET a.review_count = COALESCE(r.c, 0),
         a.rating_avg   = r.avg_rating;

  -- Organisation rollups.
  UPDATE organizations o
    LEFT JOIN (
      SELECT organization_id, COUNT(*) total, SUM(status = 'active') active
        FROM listings WHERE deleted_at IS NULL GROUP BY organization_id
    ) l ON l.organization_id = o.id
     SET o.listing_count        = COALESCE(l.total, 0),
         o.active_listing_count = COALESCE(l.active, 0);

  UPDATE organizations o
    LEFT JOIN (
      SELECT organization_id, COUNT(*) c
        FROM agents WHERE deleted_at IS NULL AND status = 'active'
       GROUP BY organization_id
    ) a ON a.organization_id = o.id
     SET o.agent_count = COALESCE(a.c, 0);

  -- A company's rating is its own reviews plus its agents' — what its profile page shows (0088).
  UPDATE organizations o
    LEFT JOIN (
      SELECT CASE WHEN subject_type = 'organization' THEN subject_id ELSE organization_id END AS org_id,
             COUNT(*) c, AVG(rating) avg_rating
        FROM reviews
       WHERE status = 'published' AND deleted_at IS NULL
         AND (subject_type = 'organization' OR (subject_type = 'agent' AND organization_id IS NOT NULL))
       GROUP BY org_id
    ) r ON r.org_id = o.id
     SET o.review_count = COALESCE(r.c, 0),
         o.rating_avg   = r.avg_rating;

  -- Category and brand rollups.
  UPDATE categories c
    LEFT JOIN (
      SELECT category_id, COUNT(*) total, SUM(status = 'active') active
        FROM listings WHERE deleted_at IS NULL GROUP BY category_id
    ) l ON l.category_id = c.id
     SET c.listing_count        = COALESCE(l.total, 0),
         c.active_listing_count = COALESCE(l.active, 0);

  UPDATE brands b
    LEFT JOIN (
      SELECT brand_id, COUNT(*) total, SUM(status = 'active') active
        FROM listings WHERE deleted_at IS NULL AND brand_id IS NOT NULL
       GROUP BY brand_id
    ) l ON l.brand_id = b.id
     SET b.listing_count        = COALESCE(l.total, 0),
         b.active_listing_count = COALESCE(l.active, 0);

  -- Account limits (0059): the live limit counts live + waiting for approval; the storage
  -- limit counts every listing the account still holds, so everything but archived.
  UPDATE accounts a
    LEFT JOIN (
      SELECT account_id,
             SUM(status IN ('pending_review', 'active')) AS live,
             SUM(status <> 'archived') AS held
        FROM listings
       WHERE deleted_at IS NULL
       GROUP BY account_id
    ) l ON l.account_id = a.id
     SET a.listing_used = COALESCE(l.live, 0),
         a.storage_used = COALESCE(l.held, 0);

  -- Collection item counts.
  UPDATE collections c
    LEFT JOIN (SELECT collection_id, COUNT(*) n FROM collection_items GROUP BY collection_id) i
      ON i.collection_id = c.id
     SET c.item_count = COALESCE(i.n, 0);

  -- Editorial term post counts.
  UPDATE editorial_terms t
    LEFT JOIN (
      SELECT pt.term_id, COUNT(*) n
        FROM post_terms pt
        JOIN posts p ON p.id = pt.post_id AND p.status = 'published' AND p.deleted_at IS NULL
       GROUP BY pt.term_id
    ) x ON x.term_id = t.id
     SET t.post_count = COALESCE(x.n, 0);

  UPDATE authors a
    LEFT JOIN (
      SELECT author_id, COUNT(*) n FROM posts
       WHERE status = 'published' AND deleted_at IS NULL GROUP BY author_id
    ) p ON p.author_id = a.id
     SET a.post_count = COALESCE(p.n, 0);
END$$
DELIMITER ;

CALL sp_refresh_entity_counters();

INSERT INTO schema_migrations (version, name) VALUES ('0088', 'company_reviews')
  ON DUPLICATE KEY UPDATE applied_at = applied_at;
