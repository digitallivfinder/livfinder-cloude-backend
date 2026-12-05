import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, ensureTestPassword, findPortalOwner, queryOne, query, execute } from "../helpers/testApp.js";
import { closePool } from "../../src/db/pool.js";
import { hashPassword } from "../../src/modules/auth/passwords.js";
import { ulid } from "../../src/utils/ids.js";

/**
 * Client portal roles (0091), against the real database: an owner builds a custom role and gives
 * it to a member, and the member can then do exactly what the role says — per page, per category,
 * own records or all — and nothing more.
 */
const PASSWORD = "LivFinder!2026";
const owner = client();
const member = client();

let account = null;
let memberUserId = null;
let memberId = null;
let roleId = null;
const email = `portal-role-${Date.now()}@example.test`;

const VIEW_REAL_ESTATE = [
  "main:dashboard:dashboard:view",
  "real-estate:listings:listings:view",
  "real-estate:listings:listings:all",
];

beforeAll(async () => {
  await ensureTestPassword(PASSWORD);
  account = await findPortalOwner();
  await owner.login(account.email, PASSWORD);

  const insert = await execute(
    `INSERT INTO users (public_id, email, email_normalized, password_hash, password_updated_at,
                        status, first_name, last_name, display_name, email_verified_at, created_at)
     VALUES (?, ?, ?, ?, NOW(3), 'active', 'Role', 'Member', 'Role Member', NOW(3), NOW(3))`,
    [ulid(), email, email, await hashPassword(PASSWORD)]
  );
  memberUserId = insert.insertId;
  const membership = await execute(
    "INSERT INTO account_members (account_id, user_id, role, status, joined_at) VALUES (?, ?, 'agent', 'active', NOW(3))",
    [account.account_id, memberUserId]
  );
  memberId = `mem_${membership.insertId}`;
});

afterAll(async () => {
  if (memberUserId) {
    await execute("DELETE FROM user_sessions WHERE user_id = ?", [memberUserId]);
    await execute("DELETE FROM account_members WHERE user_id = ?", [memberUserId]);
    await execute("DELETE FROM users WHERE id = ?", [memberUserId]);
  }
  await execute("DELETE FROM account_roles WHERE account_id = ? AND name LIKE 'Suite %'", [account?.account_id ?? 0]);
  await closePool();
});

describe("roles and members", () => {
  it("lists the ready-made roles with the company's members", async () => {
    const response = await owner.get("/v1/portal/roles");
    expect(response.status).toBe(200);
    const names = response.body.data.roles.map((role) => role.name);
    expect(names).toEqual(expect.arrayContaining(["Owner", "Admin", "Manager", "Agent", "Finance", "Viewer", "API Developer"]));
    expect(response.body.data.members.find((entry) => entry.id === memberId)?.roleName).toBe("Agent");
  });

  it("serves the layout for the company's own categories", async () => {
    const response = await owner.get("/v1/portal/roles/catalog");
    expect(response.body.data.tabs.map((tab) => tab.id)).toEqual(expect.arrayContaining(["main", "real-estate", "organization"]));
  });

  it("creates a custom role, adding the View each action needs", async () => {
    const response = await owner.send("post", "/v1/portal/roles", {
      name: `Suite Real Estate Viewer ${Date.now()}`,
      permissions: [...VIEW_REAL_ESTATE, "real-estate:leads:leads:edit"],
    });
    expect(response.status).toBe(201);
    roleId = response.body.data.id;
    expect(response.body.data.permissions).toEqual(expect.arrayContaining(["real-estate:leads:leads:view"]));
  });

  it("refuses a ready-made role's name and changes to a ready-made role", async () => {
    expect((await owner.send("post", "/v1/portal/roles", { name: "Manager", permissions: [] })).status).toBe(409);
    expect((await owner.send("patch", "/v1/portal/roles/default:agent", { name: "Changed" })).status).toBe(403);
  });

  it("gives the member the role", async () => {
    const response = await owner.send("patch", `/v1/portal/roles/members/${memberId}`, { roleId });
    expect(response.status).toBe(200);
    const row = await queryOne("SELECT account_role_id, can_manage_listings FROM account_members WHERE user_id = ?", [memberUserId]);
    expect(row.account_role_id).not.toBeNull();
    expect(row.can_manage_listings).toBe(0);
  });

  it("will not delete a role its members still hold", async () => {
    expect((await owner.send("delete", `/v1/portal/roles/${roleId}`)).status).toBe(409);
  });
});

describe("what the member can then do", () => {
  beforeAll(async () => {
    await member.login(email, PASSWORD);
  });

  it("sends the member's permissions with the session", async () => {
    const response = await member.get("/v1/auth/session");
    // Reading the session issues a new CSRF token.
    member.csrfToken = response.body.data.csrfToken;
    const access = response.body.data.portalAccess;
    expect(access.role.kind).toBe("custom");
    expect(access.permissions).toEqual(expect.arrayContaining(VIEW_REAL_ESTATE));
  });

  it("lists every real estate listing of the company and nothing else", async () => {
    const response = await member.get("/v1/portal/listings", { pageSize: 100 });
    expect(response.status).toBe(200);
    const ids = response.body.data.map((item) => item.id);
    const expected = await queryOne(
      "SELECT COUNT(*) AS n FROM listings WHERE account_id = ? AND root_category_id = 1 AND deleted_at IS NULL",
      [account.account_id]
    );
    expect(response.body.meta?.total ?? response.body.pageInfo?.total ?? ids.length).toBe(Number(expected.n));
    if (ids.length) {
      const marks = ids.map(() => "?").join(", ");
      const rows = await query(`SELECT DISTINCT root_category_id FROM listings WHERE public_id IN (${marks}) OR reference IN (${marks})`, [...ids, ...ids]);
      expect(rows.map((row) => row.root_category_id)).toEqual([1]);
    }
  });

  it("can open a listing but not change it", async () => {
    const listing = await queryOne(
      "SELECT public_id FROM listings WHERE account_id = ? AND root_category_id = 1 AND deleted_at IS NULL LIMIT 1",
      [account.account_id]
    );
    if (!listing) return;
    expect((await member.get(`/v1/portal/listings/${listing.public_id}`)).status).toBe(200);
    expect((await member.send("patch", `/v1/portal/listings/${listing.public_id}`, { title: "Not allowed" })).status).toBe(403);
  });

  it("is kept out of pages the role does not hold", async () => {
    expect((await member.get("/v1/portal/billing")).status).toBe(403);
    expect((await member.get("/v1/portal/offers")).status).toBe(403);
    expect((await member.get("/v1/portal/roles")).status).toBe(403);
    expect((await member.send("post", "/v1/portal/roles", { name: "Suite sneaky", permissions: [] })).status).toBe(403);
  });
});

describe("no one grants more than they hold", () => {
  it("refuses a role beyond the creator's own permissions", async () => {
    // Give the member Roles → Create, and nothing else of value, then let them try for more.
    await execute(
      "INSERT INTO account_role_permissions (role_id, permission_key) SELECT id, ? FROM account_roles WHERE public_id = ?",
      ["organization:roles:roles:create", roleId]
    );
    await execute(
      "INSERT INTO account_role_permissions (role_id, permission_key) SELECT id, ? FROM account_roles WHERE public_id = ?",
      ["organization:roles:roles:view", roleId]
    );
    const response = await member.send("post", "/v1/portal/roles", {
      name: `Suite Escalation ${Date.now()}`,
      permissions: ["finance:billing:billing:view"],
    });
    expect(response.status).toBe(403);
    const ok = await member.send("post", "/v1/portal/roles", {
      name: `Suite Within ${Date.now()}`,
      permissions: ["real-estate:listings:listings:view"],
    });
    expect(ok.status).toBe(201);
  });

  it("does not let the owner's role be changed", async () => {
    const ownerRow = await queryOne("SELECT id FROM account_members WHERE account_id = ? AND role = 'owner' LIMIT 1", [account.account_id]);
    const response = await owner.send("patch", `/v1/portal/roles/members/mem_${ownerRow.id}`, { roleId: "default:viewer" });
    expect(response.status).toBe(403);
  });
});
