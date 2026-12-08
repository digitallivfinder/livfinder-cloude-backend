/**
 * Purges uploaded files nothing uses any more.
 *
 * Removing a photo or document only marks its `media_assets` row deleted (`deleted_at`); the
 * file and its renditions stay in storage (S3) for ever. This finds assets that have been
 * deleted for at least --days (default 30) and are no longer used anywhere, and — only with
 * --apply — deletes their files and renditions from storage, then their rows.
 *
 * "No longer used" is checked three ways, so a file still shown somewhere is never removed:
 *   1. no row in any table whose foreign key to media_assets keeps the link (listing_media,
 *      documents, message_attachments … — read from information_schema, so a new table is
 *      covered without changing this script);
 *   2. no live asset that is a duplicate of it, and no live asset with the same storage path;
 *   3. none of its URLs (the original and every rendition) appears in any column named *url
 *      (cover images, logos, avatars copied as text).
 *
 *   node scripts/purge-deleted-media.js [--days 30] [--limit 500] [--apply]
 *   npm run media:purge-deleted -- --apply
 *
 * Without --apply it only reports what it would delete. Safe to re-run.
 */
import { execute, query } from "../src/db/query.js";
import { closePool } from "../src/db/pool.js";
import { getStorage } from "../src/config/storage.js";

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? Number(args[index + 1]) : fallback;
};
const APPLY = flag("apply");
const DAYS = Math.max(1, option("days", 30));
const LIMIT = Math.max(1, Math.min(5000, option("limit", 500)));

const ident = (name) => `\`${String(name).replace(/`/g, "")}\``;

async function keepingReferences() {
  // Foreign keys that SET NULL on delete are uses of the file; CASCADE ones are the asset's own
  // metadata (renditions, tags, EXIF …), which go with it.
  return query(
    `SELECT k.TABLE_NAME AS tableName, k.COLUMN_NAME AS columnName
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
      WHERE k.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME = 'media_assets'
        AND r.DELETE_RULE <> 'CASCADE' AND NOT (k.TABLE_NAME = 'media_assets')`
  );
}

async function urlColumns() {
  return query(
    `SELECT c.TABLE_NAME AS tableName, c.COLUMN_NAME AS columnName
       FROM information_schema.COLUMNS c
       JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
      WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE = 'BASE TABLE'
        AND c.COLUMN_NAME LIKE '%url' AND c.DATA_TYPE IN ('varchar', 'text', 'mediumtext')
        AND c.TABLE_NAME NOT IN ('media_assets', 'media_renditions')`
  );
}

async function main() {
  const candidates = await query(
    `SELECT a.id, a.public_id, a.storage_path, a.url, a.file_size_bytes
       FROM media_assets a
      WHERE a.deleted_at IS NOT NULL AND a.deleted_at < DATE_SUB(NOW(3), INTERVAL ? DAY)
        AND NOT EXISTS (SELECT 1 FROM media_assets d WHERE d.duplicate_of_id = a.id AND d.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM media_assets s WHERE s.storage_path = a.storage_path AND s.id <> a.id AND s.deleted_at IS NULL)
      ORDER BY a.deleted_at
      LIMIT ${LIMIT}`,
    [DAYS]
  );
  if (!candidates.length) {
    console.log(`Nothing to purge: no asset deleted more than ${DAYS} days ago is unused.`);
    return;
  }

  const ids = candidates.map((row) => Number(row.id));
  const inList = ids.map(() => "?").join(", ");
  const used = new Set();

  for (const { tableName, columnName } of await keepingReferences()) {
    const rows = await query(`SELECT DISTINCT ${ident(columnName)} AS id FROM ${ident(tableName)} WHERE ${ident(columnName)} IN (${inList})`, ids);
    for (const row of rows) used.add(Number(row.id));
  }

  const renditions = await query(`SELECT media_asset_id AS id, storage_path, url FROM media_renditions WHERE media_asset_id IN (${inList})`, ids);
  const urlsByAsset = new Map(candidates.map((row) => [Number(row.id), new Set([row.url].filter(Boolean))]));
  for (const rendition of renditions) if (rendition.url) urlsByAsset.get(Number(rendition.id))?.add(rendition.url);
  const assetByUrl = new Map();
  for (const [id, urls] of urlsByAsset) for (const url of urls) assetByUrl.set(url, id);
  const allUrls = [...assetByUrl.keys()];
  for (const { tableName, columnName } of await urlColumns()) {
    for (let start = 0; start < allUrls.length; start += 500) {
      const batch = allUrls.slice(start, start + 500);
      const rows = await query(
        `SELECT DISTINCT ${ident(columnName)} AS url FROM ${ident(tableName)} WHERE ${ident(columnName)} IN (${batch.map(() => "?").join(", ")})`,
        batch
      );
      for (const row of rows) used.add(assetByUrl.get(row.url));
    }
  }

  const purgeable = candidates.filter((row) => !used.has(Number(row.id)));
  const bytes = purgeable.reduce((sum, row) => sum + Number(row.file_size_bytes || 0), 0);
  console.log(
    `${candidates.length} deleted more than ${DAYS} days ago; ${used.size} still used somewhere (kept); ` +
      `${purgeable.length} unused, about ${(bytes / 1024 / 1024).toFixed(1)} MB before renditions.`
  );
  if (!APPLY) {
    for (const row of purgeable.slice(0, 20)) console.log(`  would purge ${row.public_id}  ${row.storage_path}`);
    if (purgeable.length > 20) console.log(`  … and ${purgeable.length - 20} more`);
    console.log("Dry run. Re-run with --apply to delete these files and rows.");
    return;
  }

  const storage = getStorage();
  let purged = 0;
  for (const row of purgeable) {
    const visibility = String(row.url || "").startsWith("private://") ? "private" : "public";
    const paths = [row.storage_path, ...renditions.filter((r) => Number(r.id) === Number(row.id)).map((r) => r.storage_path)].filter(Boolean);
    try {
      for (const key of paths) await storage.delete(key, { visibility });
      // Renditions and the asset's other metadata go with it (ON DELETE CASCADE).
      await execute("DELETE FROM media_assets WHERE id = ? AND deleted_at IS NOT NULL", [row.id]);
      purged += 1;
    } catch (error) {
      console.error(`  could not purge ${row.public_id}: ${error.message}`);
    }
  }
  console.log(`Purged ${purged} of ${purgeable.length}.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => closePool());
