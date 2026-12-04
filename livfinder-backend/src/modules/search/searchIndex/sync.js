import env from "../../../config/env.js";
import logger from "../../../config/logger.js";
import { allDocuments, changedDocuments, SETTINGS } from "./documents.js";
import { INDEXES, indexStats, meili, meiliConfigured, waitForTask } from "./meili.js";

/**
 * Keeps the search index a copy of MySQL.
 *
 * - Rebuild: every public row into a fresh index, then swapped in at once, so searches never see
 *   a half-built one. On start when an index is missing or empty, nightly, and `npm run search:reindex`.
 * - Changes: every SEARCH_SYNC_SECONDS, rows updated since the last pass are copied (or removed
 *   when no longer public), in batches of CHANGE_BATCH.
 *
 * Failures are logged, never thrown at a request: search answers from MySQL while the index is out.
 */

const KINDS = Object.keys(INDEXES);
const REBUILD_EVERY_MS = 24 * 60 * 60 * 1000;
const CHANGE_BATCH = 5000;
const watermarks = new Map();
// Kinds checked since this process started: an index found empty then is filled once, not on every pass.
const checked = new Set();
let lastRebuild = 0;
let running = false;

async function createIndex(uid) {
  try {
    await waitForTask(await meili("POST", "/indexes", { uid, primaryKey: "id" }));
  } catch (error) {
    if (!/already exists/i.test(error.message)) throw error;
  }
}

/** Builds `kind` from scratch beside the live index and swaps it in. Returns the document count. */
export async function rebuildIndex(kind) {
  const uid = INDEXES[kind];
  const next = `${uid}_next_${Date.now()}`;
  await createIndex(uid);
  await createIndex(next);
  await waitForTask(await meili("PATCH", `/indexes/${next}/settings`, SETTINGS[kind]));
  let count = 0;
  let newest = { at: 0, id: 0 };
  for await (const documents of allDocuments(kind)) {
    await waitForTask(await meili("POST", `/indexes/${next}/documents`, documents));
    count += documents.length;
    for (const document of documents) {
      if (document.updatedAt > newest.at || (document.updatedAt === newest.at && document.id > newest.id)) newest = { at: document.updatedAt, id: document.id };
    }
  }
  await waitForTask(await meili("POST", "/swap-indexes", [{ indexes: [uid, next] }]));
  await waitForTask(await meili("DELETE", `/indexes/${next}`));
  watermarks.set(kind, newest);
  logger.info({ index: uid, documents: count }, "search index rebuilt");
  return count;
}

/** The newest document the index holds ({ at, id }): where change copying resumes after a restart. */
async function indexWatermark(kind) {
  const result = await meili("POST", `/indexes/${INDEXES[kind]}/search`, {
    q: "",
    sort: ["updatedAt:desc", "id:desc"],
    limit: 1,
    attributesToRetrieve: ["updatedAt", "id"],
  });
  const hit = result.hits?.[0];
  return { at: Number(hit?.updatedAt) || 0, id: Number(hit?.id) || 0 };
}

/** Copies rows changed since the last pass. Returns how many documents were written or removed. */
export async function syncChanges(kind) {
  if (!watermarks.has(kind)) watermarks.set(kind, await indexWatermark(kind));
  const { upserts, deletes, newest } = await changedDocuments(kind, watermarks.get(kind), { limit: CHANGE_BATCH });
  if (upserts.length) await waitForTask(await meili("PUT", `/indexes/${INDEXES[kind]}/documents`, upserts));
  if (deletes.length) await waitForTask(await meili("POST", `/indexes/${INDEXES[kind]}/documents/delete-batch`, deletes));
  watermarks.set(kind, newest);
  return upserts.length + deletes.length;
}

async function pass({ rebuildAll = false } = {}) {
  if (running) return;
  running = true;
  try {
    for (const kind of KINDS) {
      const stats = await indexStats(INDEXES[kind]);
      if (rebuildAll || !stats || (!checked.has(kind) && !stats.numberOfDocuments)) await rebuildIndex(kind);
      else await syncChanges(kind);
      checked.add(kind);
    }
    if (rebuildAll) lastRebuild = Date.now();
  } catch (error) {
    logger.warn({ err: error }, "search index sync failed; search answers from MySQL until it recovers");
  } finally {
    running = false;
  }
}

/** Starts copying changes into the index, and the nightly rebuild. Does nothing without MEILI_URL. */
export function startSearchIndexSync() {
  if (!meiliConfigured()) return;
  lastRebuild = Date.now();
  pass();
  setInterval(() => pass({ rebuildAll: Date.now() - lastRebuild > REBUILD_EVERY_MS }), Math.max(5, env.SEARCH_SYNC_SECONDS) * 1000).unref();
}
