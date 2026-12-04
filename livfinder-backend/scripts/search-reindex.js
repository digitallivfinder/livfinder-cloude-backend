#!/usr/bin/env node
/**
 * Rebuilds the smart search index from MySQL (docs/plans/2026-12-03-smart-search.md).
 *
 * The API keeps the index up to date by itself. Run this after changing places or projects any
 * other way — db/tools/load.sh, a migration, SQL typed into a client — or to fill a new server.
 *
 *   npm run search:reindex              # places and projects
 *   npm run search:reindex locations    # one index
 */
import logger from "../src/config/logger.js";
import { INDEXES, meiliConfigured } from "../src/modules/search/searchIndex/meili.js";
import { rebuildIndex } from "../src/modules/search/searchIndex/sync.js";

if (!meiliConfigured()) {
  logger.info("MEILI_URL is not set; there is no search index to rebuild");
  process.exit(0);
}
const kinds = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(INDEXES);
for (const kind of kinds) {
  if (!INDEXES[kind]) {
    logger.error({ kind, known: Object.keys(INDEXES) }, "unknown index");
    process.exit(1);
  }
  const started = Date.now();
  const count = await rebuildIndex(kind);
  logger.info({ index: INDEXES[kind], documents: count, seconds: Math.round((Date.now() - started) / 1000) }, "rebuilt");
}
process.exit(0);
