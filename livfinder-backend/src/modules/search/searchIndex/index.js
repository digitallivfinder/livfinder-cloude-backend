import env from "../../../config/env.js";
import logger from "../../../config/logger.js";
import { query } from "../../../db/query.js";
import { getLocationsByIds, searchLocations, searchLocationsContains } from "../../locations/locations.repository.js";
import { comparable, editDistance, typoAllowance } from "../smartQuery/text.js";
import { INDEXES, meili, meiliConfigured } from "./meili.js";

/**
 * The search-index adapter (docs/plans/2026-12-03-smart-search.md, phase 2): one interface, two
 * answers. Meilisearch when MEILI_URL is set and it answers within MEILI_TIMEOUT_MS; MySQL
 * otherwise. Either way results are loaded from MySQL, in the shapes the site already uses.
 *
 * Each function takes `report(source)`, told "meilisearch" or "mysql", for the suggest route's
 * `source` field.
 */

/** After a failure Meilisearch is left alone this long, so a dead index costs no request its timeout. */
const RETRY_AFTER_MS = 30_000;
let downUntil = 0;

async function fromIndex(uid, body) {
  if (!meiliConfigured() || Date.now() < downUntil) return null;
  try {
    const result = await meili("POST", `/indexes/${uid}/search`, body, { timeoutMs: env.MEILI_TIMEOUT_MS });
    return result.hits.map((hit) => hit.id);
  } catch (error) {
    downUntil = Date.now() + RETRY_AFTER_MS;
    logger.warn({ err: error, index: uid }, "search index did not answer; using MySQL");
    return null;
  }
}

/**
 * Whether a found name is what was typed, give or take the typos the reader allows per word
 * ("dubay marena" → Dubai Marina). The reader accepts such a place as named outright.
 */
export function closeEnough(phrase, name, { prefix = false } = {}) {
  const typed = comparable(phrase).split(" ");
  const words = comparable(name).split(" ");
  const sameLength = prefix ? typed.length >= 2 && typed.length < words.length : typed.length === words.length;
  return sameLength && typed.every((word, i) => editDistance(word, words[i]) <= typoAllowance(word));
}

/** `exact` for a typo of the whole name; `prefix` for a typo of its first words ("dubai hils" → Dubai Hills Estate). */
function markMatch(phrase, entity) {
  if (closeEnough(phrase, entity.label)) return { ...entity, exact: true };
  if (closeEnough(phrase, entity.label, { prefix: true })) return { ...entity, prefix: true };
  return entity;
}

/**
 * Places for `phrase`, best first, as `/v1/public/locations` entities. `stocked` keeps only places
 * with listings: the index ranks exact names first, so among 161k places a stocked one can sit far
 * below empty ones ("marina": Dubai Marina comes 59th).
 */
export async function findLocations(phrase, { limit = 8, types = [], stocked = false, report = () => {} } = {}) {
  const filters = [
    ...(types.length ? [`type IN [${types.map((type) => JSON.stringify(type)).join(", ")}]`] : []),
    ...(stocked ? ["listingCount > 0"] : []),
  ];
  const filter = filters.length ? filters : undefined;
  const ids = await fromIndex(INDEXES.locations, { q: phrase, limit, attributesToRetrieve: ["id"], filter });
  if (ids) {
    report("meilisearch");
    const byId = new Map((await getLocationsByIds(ids)).map((entity) => [entity.locationId, entity]));
    return ids
      .map((id) => byId.get(Number(id)))
      .filter(Boolean)
      .map((entity) => markMatch(phrase, entity));
  }

  report("mysql");
  if (stocked) return (await searchLocationsContains({ q: phrase, types, limit: limit * 5 })).filter((entity) => Number(entity.listingCount) > 0).slice(0, limit);
  const found = await searchLocations({ q: phrase, types, limit });
  if (found.length >= 5) return found;
  const seen = new Set(found.map((entity) => entity.id));
  const contains = await searchLocationsContains({ q: phrase, types, limit });
  return [...found, ...contains.filter((entity) => !seen.has(entity.id))].slice(0, limit);
}

const PROJECT_COLUMNS = `ps.project_id, ps.name, ps.slug, ps.canonical_path, ps.developer_name,
  ps.location_label, ps.cover_image_url, ps.active_listing_count`;

function projectItem(row) {
  return {
    id: Number(row.project_id),
    name: row.name,
    slug: row.slug,
    canonicalPath: row.canonical_path,
    developer: row.developer_name || null,
    locationLabel: row.location_label || null,
    coverImageUrl: row.cover_image_url || null,
    listingCount: Number(row.active_listing_count) || 0,
  };
}

/** Public projects (developments) for `text`, best first. Only rows still in `project_search`. */
export async function findProjects(text, { limit = 5, report = () => {} } = {}) {
  const ids = await fromIndex(INDEXES.projects, { q: text, limit, attributesToRetrieve: ["id"] });
  if (ids) {
    report("meilisearch");
    if (!ids.length) return [];
    const rows = await query(`SELECT ${PROJECT_COLUMNS} FROM project_search ps WHERE ps.project_id IN (${ids.map(() => "?").join(", ")})`, ids);
    const byId = new Map(rows.map((row) => [Number(row.project_id), row]));
    return ids.map((id) => byId.get(Number(id))).filter(Boolean).map(projectItem);
  }

  report("mysql");
  const safeLimit = Math.min(20, Math.max(1, Number(limit) || 5));
  const rows = await query(
    `SELECT ${PROJECT_COLUMNS} FROM project_search ps
      WHERE ps.name LIKE ? OR ps.developer_name LIKE ?
      ORDER BY (ps.name LIKE ?) DESC, ps.active_listing_count DESC, ps.name
      LIMIT ${safeLimit}`,
    [`%${text}%`, `%${text}%`, `${text}%`]
  );
  return rows.map(projectItem);
}
