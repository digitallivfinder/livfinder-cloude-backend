import { query } from "../../../db/query.js";
import { LEVEL_TO_TYPE } from "../../locations/locations.repository.js";

/**
 * What the search index holds, read from MySQL (the source of truth). The index only finds ids;
 * results are always loaded back from MySQL, so a stale copy can never show something the site
 * no longer has. Only public data: active, searchable places; projects in `project_search`.
 */

const BATCH = 5000;

/** Typo rules matching the reader's: none under 4 letters, one up to 7, two from 8. */
const TYPO_TOLERANCE = { enabled: true, minWordSizeForTypos: { oneTypo: 4, twoTypos: 8 } };

export const SETTINGS = {
  locations: {
    searchableAttributes: ["name", "nameAscii", "slug", "within"],
    // listingCount: the dropdown also asks for stocked places only (see findLocations `stocked`).
    filterableAttributes: ["type", "countrySlug", "listingCount"],
    sortableAttributes: ["updatedAt", "id", "listingCount"],
    rankingRules: ["words", "typo", "proximity", "attribute", "exactness", "listingCount:desc", "isCoreMarket:desc", "sort"],
    typoTolerance: TYPO_TOLERANCE,
  },
  projects: {
    searchableAttributes: ["name", "developer", "locationLabel", "slug"],
    sortableAttributes: ["updatedAt", "id"],
    rankingRules: ["words", "typo", "proximity", "attribute", "exactness", "listingCount:desc", "sort"],
    typoTolerance: TYPO_TOLERANCE,
  },
};

const LOCATION_SQL = `
  SELECT l.id, l.level, l.depth, l.name, l.name_ascii, l.slug, l.latitude, l.longitude,
         l.active_listing_count, l.is_core_market, UNIX_TIMESTAMP(l.updated_at) AS updated,
         (l.deleted_at IS NULL AND l.status = 'active' AND l.is_searchable = 1 AND l.merged_into_id IS NULL) AS public,
         co.slug AS country_slug, co.name AS country_name, st.name AS state_name,
         ct.name AS city_name, cm.name AS community_name
    FROM locations l
    LEFT JOIN locations co ON co.id = l.country_id
    LEFT JOIN locations st ON st.id = l.state_id
    LEFT JOIN locations ct ON ct.id = l.city_id
    LEFT JOIN locations cm ON cm.id = l.community_id`;

function locationDocument(row) {
  const within = [row.community_name, row.city_name, row.state_name, row.country_name]
    .filter((name, index, names) => name && name !== row.name && name !== names[index - 1])
    .join(", ");
  return {
    id: Number(row.id),
    type: LEVEL_TO_TYPE[row.level] || row.level,
    name: row.name,
    ...(row.name_ascii && row.name_ascii !== row.name ? { nameAscii: row.name_ascii } : {}),
    slug: String(row.slug || "").replace(/-/g, " "),
    within,
    countrySlug: row.country_slug || (row.level === "country" ? row.slug : null),
    listingCount: Number(row.active_listing_count) || 0,
    isCoreMarket: Number(row.is_core_market) === 1,
    updatedAt: Number(row.updated) || 0,
    ...(row.latitude !== null && row.longitude !== null ? { _geo: { lat: Number(row.latitude), lng: Number(row.longitude) } } : {}),
  };
}

const PROJECT_SQL = `
  SELECT ps.project_id, ps.name, ps.slug, ps.developer_name, ps.location_label, ps.active_listing_count,
         UNIX_TIMESTAMP(COALESCE(ps.source_updated_at, ps.published_at)) AS updated
    FROM project_search ps`;

function projectDocument(row) {
  return {
    id: Number(row.project_id),
    name: row.name,
    slug: String(row.slug || "").replace(/-/g, " "),
    developer: row.developer_name || null,
    locationLabel: row.location_label || null,
    listingCount: Number(row.active_listing_count) || 0,
    updatedAt: Number(row.updated) || 0,
  };
}

/** Every public document of `kind`, in batches (keyset pages, so 161k places stay cheap). */
export async function* allDocuments(kind) {
  let after = 0;
  for (;;) {
    const rows =
      kind === "locations"
        ? await query(`${LOCATION_SQL} WHERE l.id > ? AND l.deleted_at IS NULL AND l.status = 'active' AND l.is_searchable = 1 AND l.merged_into_id IS NULL ORDER BY l.id LIMIT ${BATCH}`, [after])
        : await query(`${PROJECT_SQL} WHERE ps.project_id > ? ORDER BY ps.project_id LIMIT ${BATCH}`, [after]);
    if (!rows.length) return;
    yield rows.map(kind === "locations" ? locationDocument : projectDocument);
    after = Number(kind === "locations" ? rows[rows.length - 1].id : rows[rows.length - 1].project_id);
    if (rows.length < BATCH) return;
  }
}

/**
 * Rows changed after `since` ({ at: unix seconds, id }, the last row copied): `upserts` to copy,
 * `deletes` (ids) no longer public, and the new bookmark `newest`. Ordered by time then id, so a
 * batch that ends inside a second resumes exactly where it stopped. A project that left
 * `project_search` is not seen here: the nightly rebuild drops it, and until then it is filtered
 * out when results are loaded from MySQL.
 */
export async function changedDocuments(kind, since, { limit = BATCH } = {}) {
  const at = Number(since?.at) || 0;
  const id = Number(since?.id) || 0;
  const rows =
    kind === "locations"
      ? await query(
          `${LOCATION_SQL}
            WHERE l.updated_at > FROM_UNIXTIME(?) OR (l.updated_at = FROM_UNIXTIME(?) AND l.id > ?)
            ORDER BY l.updated_at, l.id LIMIT ${limit}`,
          [at, at, id]
        )
      : await query(
          `${PROJECT_SQL}
            WHERE COALESCE(ps.source_updated_at, ps.published_at) > FROM_UNIXTIME(?)
               OR (COALESCE(ps.source_updated_at, ps.published_at) = FROM_UNIXTIME(?) AND ps.project_id > ?)
            ORDER BY COALESCE(ps.source_updated_at, ps.published_at), ps.project_id LIMIT ${limit}`,
          [at, at, id]
        );
  const last = rows[rows.length - 1];
  const newest = last ? { at: Number(last.updated) || 0, id: Number(kind === "locations" ? last.id : last.project_id) } : { at, id };
  if (kind === "locations") {
    return {
      upserts: rows.filter((row) => Number(row.public) === 1).map(locationDocument),
      deletes: rows.filter((row) => Number(row.public) !== 1).map((row) => Number(row.id)),
      newest,
    };
  }
  return { upserts: rows.map(projectDocument), deletes: [], newest };
}
