import { query, queryOne } from "../../db/query.js";

/**
 * Where the visitor is right now, as catalogue ids, for the homepage hero
 * (docs/plans/2026-12-03-hero-by-visitor-location.md).
 *
 * The website reads the edge's IP headers on every request and sends the raw values: an ISO
 * country code, the ISO 3166-2 subdivision code without its country prefix ("DU" for Dubai), and
 * the city's name. Anything that doesn't match the catalogue is dropped and that level skipped —
 * no guessing. Never the account's country, a saved place or the geo cookie (owner, 2026-12-02).
 *
 *   nearbyIds  the other members of every country group the country belongs to (0092)
 *   regionIds  the other countries in the same UN subregion ("Western Asia")
 */
const EMPTY = { countryId: null, stateId: null, cityId: null, nearbyIds: [], regionIds: [] };

export async function resolveVisitorLocation({ country, region, city } = {}) {
  const iso2 = /^[A-Za-z]{2}$/.test(country || "") ? country.toUpperCase() : null;
  if (!iso2) return EMPTY;
  const profile = await queryOne(
    "SELECT location_id, subregion FROM location_country_profiles WHERE iso2 = ?",
    [iso2]
  );
  if (!profile) return EMPTY;
  const countryId = Number(profile.location_id);

  const [stateId, nearbyIds, regionIds] = await Promise.all([
    region ? stateIdFor(countryId, iso2, String(region).toUpperCase()) : null,
    nearbyCountryIds(countryId),
    profile.subregion ? subregionCountryIds(countryId, profile.subregion) : [],
  ]);
  const cityId = city ? await cityIdFor(countryId, stateId, String(city).trim()) : null;

  return { countryId, stateId, cityId, nearbyIds, regionIds: regionIds.filter((id) => !nearbyIds.includes(id)) };
}

async function stateIdFor(countryId, iso2, code) {
  const row = await queryOne(
    `SELECT l.id FROM location_state_profiles sp
       JOIN locations l ON l.id = sp.location_id
      WHERE l.country_id = ? AND l.level = 'state' AND l.deleted_at IS NULL
        AND (sp.iso3166_2 = ? OR sp.state_code = ?)
      LIMIT 1`,
    [countryId, `${iso2}-${code}`, code]
  );
  return row ? Number(row.id) : null;
}

/**
 * A city must sit under the resolved state when there is one; the busiest namesake wins. A state
 * with no cities of its own is a level above the catalogue's (the edge says England, London sits
 * under Westminster), so then the city is looked for in the whole country.
 */
async function cityIdFor(countryId, stateId, name) {
  if (!name || name.length > 120) return null;
  if (stateId && !(await queryOne("SELECT 1 FROM locations WHERE level = 'city' AND state_id = ? LIMIT 1", [stateId]))) stateId = null;
  // The edge says "New York" where the catalogue says "New York City" (Kuwait City likewise), and
  // the other way round.
  const bare = name.replace(/\s+city$/i, "");
  for (const candidate of [...new Set([name, `${name} City`, bare])]) {
    const row = await queryOne(
      `SELECT id FROM locations
        WHERE level = 'city' AND country_id = ? AND deleted_at IS NULL
          AND (name = ? OR name_ascii = ?)
          ${stateId ? "AND state_id = ?" : ""}
        ORDER BY listing_count DESC, population DESC, id
        LIMIT 1`,
      stateId ? [countryId, candidate, candidate, stateId] : [countryId, candidate, candidate]
    );
    if (row) return Number(row.id);
  }
  // Last, inside the visitor's own state only (so a namesake elsewhere cannot match): a catalogue
  // name that starts with the edge's ("Frankfurt" → "Frankfurt am Main").
  if (stateId && name.length >= 4) {
    const row = await queryOne(
      `SELECT id FROM locations
        WHERE level = 'city' AND country_id = ? AND state_id = ? AND deleted_at IS NULL AND name LIKE ?
        ORDER BY listing_count DESC, population DESC, id
        LIMIT 1`,
      [countryId, stateId, `${bare.replace(/[\\%_]/g, (char) => `\\${char}`)} %`]
    );
    if (row) return Number(row.id);
  }
  return null;
}

async function nearbyCountryIds(countryId) {
  try {
    const rows = await query(
      `SELECT DISTINCT other.country_location_id AS id
         FROM country_group_members mine
         JOIN country_group_members other ON other.group_id = mine.group_id
        WHERE mine.country_location_id = ? AND other.country_location_id <> ?`,
      [countryId, countryId]
    );
    return rows.map((row) => Number(row.id));
  } catch (error) {
    // A server that has not run 0092 yet still gets a hero, just without the nearby step.
    if ((error?.cause ?? error)?.code === "ER_NO_SUCH_TABLE") return [];
    throw error;
  }
}

async function subregionCountryIds(countryId, subregion) {
  const rows = await query(
    "SELECT location_id AS id FROM location_country_profiles WHERE subregion = ? AND location_id <> ?",
    [subregion, countryId]
  );
  return rows.map((row) => Number(row.id));
}

/** `{ city, country }`: the catalogue's names for a resolved location, null where unknown. */
export async function visitorPlace({ countryId, cityId } = {}) {
  const ids = [cityId, countryId].filter(Boolean);
  if (!ids.length) return { city: null, country: null };
  const rows = await query(`SELECT id, name FROM locations WHERE id IN (${ids.map(() => "?").join(", ")})`, ids);
  const name = (id) => rows.find((row) => Number(row.id) === id)?.name ?? null;
  return { city: cityId ? name(cityId) : null, country: countryId ? name(countryId) : null };
}
