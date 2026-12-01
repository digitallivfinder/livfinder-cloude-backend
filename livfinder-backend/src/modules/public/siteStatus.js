import { query, queryValue } from "../../db/query.js";
import { CATEGORY_DEFINITIONS, categoryByRootId } from "../../utils/categories.js";

/**
 * Launch controls an admin changes from the admin portal (0089).
 *
 *   mode        "live" | "coming_soon" — the whole public website.
 *   categories  one entry per root category: "live" | "coming_soon" | "off".
 *
 * The website, the client portal and admin all read this one answer. Everything here is
 * "live" on a database that has not been migrated to 0089 yet, so nothing disappears before
 * the migration has run.
 */
export const SITE_MODES = Object.freeze(["live", "coming_soon"]);
export const CATEGORY_AVAILABILITY = Object.freeze(["live", "coming_soon", "off"]);

let columnReady = null;
export function availabilityReady() {
  if (!columnReady) {
    columnReady = (async () => {
      try {
        const n = await queryValue(
          `SELECT COUNT(*) FROM information_schema.columns
            WHERE table_schema = DATABASE() AND table_name = 'categories' AND column_name = 'availability'`
        );
        return Number(n) > 0;
      } catch {
        columnReady = null;
        return false;
      }
    })();
  }
  return columnReady;
}

export async function readSiteStatus() {
  const ready = await availabilityReady();
  const [rows, mode] = await Promise.all([
    ready ? query("SELECT id, availability FROM categories WHERE parent_id IS NULL AND deleted_at IS NULL") : [],
    queryValue("SELECT value FROM settings WHERE group_key = 'general' AND setting_key = 'site_mode'"),
  ]);
  const byRoot = new Map(rows.map((row) => [Number(row.id), row.availability]));
  return {
    mode: mode === "coming_soon" ? "coming_soon" : "live",
    categories: CATEGORY_DEFINITIONS.map((definition) => ({
      code: definition.dbCode,
      frontendId: definition.frontendId,
      routeBase: definition.routeBase,
      label: definition.label,
      availability: byRoot.get(definition.rootId) || "live",
    })),
  };
}

/** The availability of one root category id. */
export async function rootCategoryAvailability(rootId) {
  if (!(await availabilityReady()) || !categoryByRootId(rootId)) return "live";
  return (await queryValue("SELECT availability FROM categories WHERE id = ?", [rootId])) || "live";
}

/** SQL: `<column>` (a root category id) belongs to a live category. "" before 0089. */
export async function liveRootCondition(column) {
  if (!(await availabilityReady())) return "";
  return `${column} NOT IN (SELECT id FROM categories WHERE parent_id IS NULL AND availability <> 'live')`;
}

/**
 * SQL: `<column>` (a root category id) is in a live category — the portal leaves out Coming soon
 * and Off categories' listings. "" when every category is live, so the usual queries run unchanged.
 */
export async function portalCategoryCondition(column) {
  if (!(await availabilityReady())) return "";
  const locked = await query("SELECT id FROM categories WHERE parent_id IS NULL AND availability <> 'live'");
  return locked.length ? `${column} NOT IN (${locked.map((row) => Number(row.id)).join(", ")})` : "";
}
