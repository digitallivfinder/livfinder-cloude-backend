import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, ensureTestPassword, execute, findPortalOwner, query, queryOne } from "../helpers/testApp.js";
import { closePool } from "../../src/db/pool.js";

/**
 * The portal dashboard leaves out categories an admin has switched Off or to Coming soon (0089),
 * as the portal's listing lists already do. Switches one category and puts it back.
 */
const PASSWORD = "LivFinder!2026";
const person = client();
let owner = null;
let rootId = null;
let before = null;

beforeAll(async () => {
  await ensureTestPassword(PASSWORD);
  owner = await findPortalOwner();
  await person.login(owner.email, PASSWORD);
  // The root category holding most of this account's listings.
  const row = await queryOne(
    `SELECT root_category_id AS id, COUNT(*) AS n FROM listings
      WHERE account_id = ? AND deleted_at IS NULL GROUP BY root_category_id ORDER BY n DESC LIMIT 1`,
    [owner.account_id]
  );
  rootId = Number(row.id);
  before = (await queryOne("SELECT availability FROM categories WHERE id = ?", [rootId])).availability;
});

afterAll(async () => {
  if (rootId) await execute("UPDATE categories SET availability = ? WHERE id = ?", [before || "live", rootId]);
  await closePool();
});

const dashboard = async () => (await person.get("/v1/portal/dashboard")).body.data;

describe("portal dashboard and category availability", () => {
  it("drops an Off category's listings from the counts, and brings them back when live", async () => {
    await execute("UPDATE categories SET availability = 'live' WHERE id = ?", [rootId]);
    const live = await dashboard();
    const [{ n }] = await query("SELECT COUNT(*) AS n FROM listings WHERE account_id = ? AND root_category_id = ? AND deleted_at IS NULL", [owner.account_id, rootId]);
    expect(Number(n)).toBeGreaterThan(0);

    await execute("UPDATE categories SET availability = 'off' WHERE id = ?", [rootId]);
    const off = await dashboard();
    expect(off.listingsOverview.total).toBe(live.listingsOverview.total - Number(n));
    expect(off.recentListings.every((listing) => listing.rootCategoryId !== rootId)).toBe(true);

    await execute("UPDATE categories SET availability = 'live' WHERE id = ?", [rootId]);
    expect((await dashboard()).listingsOverview.total).toBe(live.listingsOverview.total);
  });
});
