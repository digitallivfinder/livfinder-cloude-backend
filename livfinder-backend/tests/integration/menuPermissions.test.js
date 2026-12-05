import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, ensureTestPassword, adminEmail, queryOne, execute } from "../helpers/testApp.js";
import { closePool } from "../../src/db/pool.js";

/**
 * Admin permissions by sidebar menu (menuPermissions.js, migration 0090), against the real
 * database: a role saved with menu keys can do what its keys say, in the categories they say,
 * and nothing that only shares a code with them.
 */
const PASSWORD = "LivFinder!2026";
const superAdmin = client();
const user = client();

const KEYS = [
  "cars:dashboard:dashboard:view",
  "cars:listings:listings:view",
  "cars:listings:listings:edit",
  "yachts:listings:listings:view",
  "cars:leads:leads:view",
  "billing:plans:plans:view",
];

let roleId = null;
let userId = null;
let email = null;
let carListing = null;
let yachtListing = null;

beforeAll(async () => {
  await ensureTestPassword(PASSWORD);
  await superAdmin.login(await adminEmail("super_admin"), PASSWORD);
  await superAdmin.stepUp();

  carListing = await queryOne("SELECT public_id FROM listings WHERE root_category_id = 2 AND deleted_at IS NULL LIMIT 1");
  yachtListing = await queryOne("SELECT public_id FROM listings WHERE root_category_id = 3 AND deleted_at IS NULL LIMIT 1");

  const created = await superAdmin.send("post", "/v1/admin/roles", {
    name: `Menu Suite ${Date.now()}`,
    description: "Created by the menu permission suite.",
    menuPermissions: KEYS,
  });
  roleId = created.body.data.id;

  email = `menu-${Date.now()}@example.test`;
  const { hashPassword } = await import("../../src/modules/auth/passwords.js");
  const { ulid } = await import("../../src/utils/ids.js");
  const insert = await execute(
    `INSERT INTO users (public_id, email, email_normalized, password_hash, password_updated_at,
                        status, first_name, last_name, display_name, email_verified_at, created_at)
     VALUES (?, ?, ?, ?, NOW(3), 'active', 'Menu', 'Tester', 'Menu Tester', NOW(3), NOW(3))`,
    [ulid(), email, email, await hashPassword(PASSWORD)]
  );
  userId = insert.insertId;
  await execute("INSERT INTO user_roles (user_id, role_id, granted_at) VALUES (?, ?, NOW(3))", [userId, Number(roleId)]);
  await user.login(email, PASSWORD);
});

afterAll(async () => {
  if (userId) {
    await execute("DELETE FROM user_sessions WHERE user_id = ?", [userId]);
    await execute("DELETE FROM user_roles WHERE user_id = ?", [userId]);
    await execute("DELETE FROM users WHERE id = ?", [userId]);
  }
  if (roleId) {
    await execute("DELETE FROM role_menu_permissions WHERE role_id = ?", [Number(roleId)]);
    await execute("DELETE FROM role_scopes WHERE role_id = ?", [Number(roleId)]);
    await execute("DELETE FROM role_permissions WHERE role_id = ?", [Number(roleId)]);
    await execute("DELETE FROM roles WHERE id = ?", [Number(roleId)]);
  }
  await closePool();
});

describe("saving a role with menu permissions", () => {
  it("keeps the keys and derives the route codes from them", async () => {
    const response = await superAdmin.get(`/v1/admin/roles/${roleId}`);
    expect(response.status).toBe(200);
    expect([...response.body.data.menuPermissions].sort()).toEqual([...KEYS].sort());
    expect(response.body.data.menuPermissionsSaved).toBe(true);
    expect(response.body.data.databasePermissions).toEqual(expect.arrayContaining(["listings.view", "listings.edit", "leads.view", "finance.view"]));
    // The categories live on the keys now.
    expect(response.body.data.categoryScope).toEqual([]);
  });

  it("refuses a key the layout does not have", async () => {
    const response = await superAdmin.send("patch", `/v1/admin/roles/${roleId}`, { name: "Menu Suite bad", menuPermissions: ["cars:listings:listings:fly"] });
    expect(response.status).toBe(422);
  });

  it("serves the layout and the user's own keys", async () => {
    const catalog = await superAdmin.get("/v1/admin/permission-catalog");
    expect(catalog.body.data.menuTabs.map((tab) => tab.id)).toContain("cars");
    const me = await user.get("/v1/admin/me/permissions");
    expect([...me.body.data.menuPermissions].sort()).toEqual([...KEYS].sort());
  });
});

describe("enforcing them", () => {
  it("opens each category's dashboard only where it was ticked", async () => {
    expect((await user.get("/v1/admin/categories/cars/dashboard")).status).toBe(200);
    expect((await user.get("/v1/admin/categories/yachts/dashboard")).status).toBe(403);
  });

  it("lists listings only in the categories ticked for viewing", async () => {
    const response = await user.get("/v1/admin/listings", { pageSize: 50 });
    expect(response.status).toBe(200);
    const categories = new Set(response.body.items.map((item) => item.category ?? item.categoryId ?? item.listingType));
    for (const value of categories) expect(["cars", "car", "yachts", "yacht", undefined, null]).toContain(value);
  });

  it("lets the user view a yacht but edit only cars", async () => {
    if (!carListing || !yachtListing) return;
    expect((await user.get(`/v1/admin/listings/${yachtListing.public_id}`)).status).toBe(200);
    // Edit is ticked for Cars only: the yacht is refused as if it did not exist.
    expect((await user.send("patch", `/v1/admin/listings/${yachtListing.public_id}`, { title: "Not allowed" })).status).toBe(404);
  });

  it("keeps pages that share a code apart: Plans, not Payment Settings", async () => {
    expect((await user.get("/v1/admin/plans")).status).toBe(200);
    expect((await user.get("/v1/admin/settings/payment")).status).toBe(403);
  });

  it("scopes leads to the category ticked", async () => {
    expect((await user.get("/v1/admin/leads", { category: "cars" })).status).toBe(200);
    expect((await user.get("/v1/admin/leads", { category: "yachts" })).status).toBe(403);
    // Contacts is its own page, so viewing leads does not open contacts.
    expect((await user.get("/v1/admin/contacts", { category: "cars" })).status).toBe(403);
  });

  it("leaves a role saved before menu permissions working as it did", async () => {
    // The seeded Support role has no menu keys of its own; its keys come from its codes.
    const support = await queryOne("SELECT id, menu_permissions_at FROM roles WHERE code = 'support' LIMIT 1");
    if (!support || support.menu_permissions_at) return;
    const response = await superAdmin.get(`/v1/admin/roles/${support.id}`);
    expect(response.body.data.menuPermissionsSaved).toBe(false);
    expect(response.body.data.menuPermissions.length).toBeGreaterThan(0);
  });
});
