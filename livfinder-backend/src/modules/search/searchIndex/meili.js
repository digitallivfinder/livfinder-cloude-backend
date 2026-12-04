import env from "../../../config/env.js";

/**
 * A small Meilisearch REST client (no SDK: the API needs five calls). See
 * docs/plans/2026-12-03-smart-search.md, phase 2.
 */

/** The indexes the smart search reads. Only public data goes in: active places, public projects. */
export const INDEXES = {
  locations: "lf_locations",
  projects: "lf_projects",
};

export function meiliConfigured() {
  return Boolean(env.MEILI_URL);
}

export async function meili(method, path, body, { timeoutMs = 30_000 } = {}) {
  const response = await fetch(`${env.MEILI_URL}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(env.MEILI_MASTER_KEY ? { Authorization: `Bearer ${env.MEILI_MASTER_KEY}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) {
    const error = new Error(data?.message || `Meilisearch answered ${response.status}`);
    error.status = response.status;
    error.code = data?.code || null;
    throw error;
  }
  return data;
}

/** Waits for an indexing task to finish; throws when it failed. */
export async function waitForTask(task, { timeoutMs = 10 * 60 * 1000 } = {}) {
  const uid = task?.taskUid ?? task?.uid;
  if (uid === undefined) return null;
  const until = Date.now() + timeoutMs;
  for (;;) {
    const state = await meili("GET", `/tasks/${uid}`);
    if (state.status === "succeeded") return state;
    if (state.status === "failed" || state.status === "canceled") {
      throw new Error(`Meilisearch task ${uid} ${state.status}: ${state.error?.message || "no reason given"}`);
    }
    if (Date.now() > until) throw new Error(`Meilisearch task ${uid} did not finish in time`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** The index's stats, or null when it does not exist yet. */
export async function indexStats(uid) {
  try {
    return await meili("GET", `/indexes/${uid}/stats`, undefined, { timeoutMs: 5000 });
  } catch (error) {
    if (error.code === "index_not_found") return null;
    throw error;
  }
}
