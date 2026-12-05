import { query, queryOne, execute } from "../../db/query.js";
import { withTransaction } from "../../db/transaction.js";
import { AppError } from "../../utils/errors.js";
import { ulid } from "../../utils/ids.js";
import {
  DEFAULT_PORTAL_ROLES, allPortalKeys, defaultRole, defaultRoleForMemberRole, defaultRoleKeys, flagsFromKeys,
  isPortalKey, memberPortalKeys, portalPermissionCatalog, withViews,
} from "./portalPermissions.js";

/**
 * A company's roles in the client portal (0091): the ready-made ones (read only) and the custom
 * ones its admin builds, and which role each member has.
 *
 * Role ids on the wire: `default:<code>` for a ready-made role, the public id for a custom one.
 * Nobody can create, edit or give a role holding a permission they do not hold themselves.
 */

const DEFAULT_PREFIX = "default:";
const isIso = (value) => (value ? new Date(value).toISOString() : null);

/** The member counts per role, for the role list. */
async function memberCounts(accountId) {
  const rows = await query(
    `SELECT role, portal_role, account_role_id FROM account_members
      WHERE account_id = ? AND status IN ('active', 'invited', 'suspended')`,
    [accountId]
  );
  const counts = new Map();
  for (const row of rows) {
    const id = row.account_role_id ? `custom:${row.account_role_id}`
      : `${DEFAULT_PREFIX}${row.role === "owner" ? "owner" : defaultRole(row.portal_role) ? row.portal_role : defaultRoleForMemberRole(row.role)}`;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts;
}

export function catalog(categories) {
  return {
    tabs: portalPermissionCatalog(categories),
    // With their keys, so the editor can start a new role from one.
    defaults: DEFAULT_PORTAL_ROLES.map((role) => ({ id: `${DEFAULT_PREFIX}${role.code}`, code: role.code, name: role.name, permissions: defaultRoleKeys(role.code, categories) })),
  };
}

export async function listRoles({ accountId, categories }) {
  const [customs, keys, counts] = await Promise.all([
    query(
      `SELECT r.id, r.public_id, r.name, r.description, r.based_on, r.created_at, r.updated_at,
              TRIM(CONCAT_WS(' ', u.first_name, u.last_name)) AS created_by
         FROM account_roles r LEFT JOIN users u ON u.id = r.created_by_user_id
        WHERE r.account_id = ? ORDER BY r.name`,
      [accountId]
    ),
    query(
      `SELECT p.role_id, p.permission_key FROM account_role_permissions p
         JOIN account_roles r ON r.id = p.role_id WHERE r.account_id = ?`,
      [accountId]
    ),
    memberCounts(accountId),
  ]);
  const defaults = DEFAULT_PORTAL_ROLES.map((role) => ({
    id: `${DEFAULT_PREFIX}${role.code}`,
    name: role.name,
    description: null,
    type: "default",
    locked: true,
    permissions: defaultRoleKeys(role.code, categories),
    memberCount: counts.get(`${DEFAULT_PREFIX}${role.code}`) || 0,
  }));
  const custom = customs.map((role) => ({
    id: role.public_id,
    name: role.name,
    description: role.description,
    type: "custom",
    locked: false,
    basedOn: role.based_on,
    permissions: memberPortalKeys({
      customKeys: keys.filter((entry) => String(entry.role_id) === String(role.id)).map((entry) => entry.permission_key),
      categories,
    }),
    memberCount: counts.get(`custom:${role.id}`) || 0,
    createdBy: role.created_by || null,
    createdAt: isIso(role.created_at),
    updatedAt: isIso(role.updated_at),
  }));
  return [...defaults, ...custom];
}

export async function getRole({ accountId, categories, id }) {
  const role = (await listRoles({ accountId, categories })).find((entry) => entry.id === id);
  if (!role) throw AppError.notFound("That role was not found.");
  return role;
}

/** Keys checked against the layout, Views added, and nothing the actor does not hold. */
function checkedKeys(keys, actorKeys, categories) {
  const available = new Set(allPortalKeys(categories));
  const unknown = keys.filter((key) => !isPortalKey(key));
  if (unknown.length) throw AppError.validation("Unknown permissions.");
  const clean = withViews(keys.filter((key) => available.has(key)));
  const beyond = clean.filter((key) => !actorKeys.has(key));
  if (beyond.length) {
    throw AppError.forbidden("A role cannot hold permissions you do not have yourself.");
  }
  return clean;
}

async function assertUniqueName(accountId, name, exceptId = null) {
  if (DEFAULT_PORTAL_ROLES.some((role) => role.name.toLowerCase() === name.toLowerCase())) {
    throw AppError.conflict("A ready-made role already has that name.");
  }
  const clash = await queryOne(
    "SELECT id FROM account_roles WHERE account_id = ? AND name = ? AND (? IS NULL OR id <> ?) LIMIT 1",
    [accountId, name, exceptId, exceptId]
  );
  if (clash) throw AppError.conflict("Another role already has that name.");
}

/** Members holding a custom role get its flags written, so the stored columns stay in step. */
async function syncMembersOf(roleId, keys, executor) {
  const flags = flagsFromKeys(keys);
  const columns = Object.keys(flags);
  await execute(
    `UPDATE account_members SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE account_role_id = ?`,
    [...columns.map((column) => flags[column]), roleId],
    executor
  );
}

export async function createRole({ accountId, categories, actorKeys, userId, payload }) {
  const name = payload.name.trim();
  await assertUniqueName(accountId, name);
  const keys = checkedKeys(payload.permissions ?? [], actorKeys, categories);
  const basedOn = defaultRole(payload.basedOn) && payload.basedOn !== "owner" ? payload.basedOn : "viewer";
  const publicId = ulid();
  await withTransaction(async (connection) => {
    const result = await execute(
      `INSERT INTO account_roles (public_id, account_id, name, description, based_on, created_by_user_id, updated_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [publicId, accountId, name, payload.description?.trim() || null, basedOn, userId, userId],
      connection
    );
    for (const key of keys) {
      await execute("INSERT INTO account_role_permissions (role_id, permission_key) VALUES (?, ?)", [result.insertId, key], connection);
    }
  });
  return getRole({ accountId, categories, id: publicId });
}

async function customRow(accountId, id) {
  if (String(id).startsWith(DEFAULT_PREFIX)) throw AppError.forbidden("Ready-made roles cannot be changed. Duplicate one instead.");
  const row = await queryOne("SELECT id, name FROM account_roles WHERE account_id = ? AND public_id = ? LIMIT 1", [accountId, id]);
  if (!row) throw AppError.notFound("That role was not found.");
  return row;
}

export async function updateRole({ accountId, categories, actorKeys, userId, id, payload }) {
  const row = await customRow(accountId, id);
  const name = payload.name?.trim() || row.name;
  await assertUniqueName(accountId, name, row.id);
  // The role's keys for categories this company does not have (any more) are kept as they are.
  const stored = (await query("SELECT permission_key FROM account_role_permissions WHERE role_id = ?", [row.id])).map((entry) => entry.permission_key);
  const available = new Set(allPortalKeys(categories));
  const keys = payload.permissions ? checkedKeys(payload.permissions, actorKeys, categories) : stored.filter((key) => available.has(key));
  const kept = stored.filter((key) => !available.has(key));
  await withTransaction(async (connection) => {
    await execute(
      "UPDATE account_roles SET name = ?, description = ?, updated_by_user_id = ? WHERE id = ?",
      [name, payload.description === undefined ? null : payload.description?.trim() || null, userId, row.id],
      connection
    );
    if (payload.permissions) {
      await execute("DELETE FROM account_role_permissions WHERE role_id = ?", [row.id], connection);
      for (const key of [...keys, ...kept]) {
        await execute("INSERT INTO account_role_permissions (role_id, permission_key) VALUES (?, ?)", [row.id, key], connection);
      }
      await syncMembersOf(row.id, keys, connection);
    }
  });
  return getRole({ accountId, categories, id });
}

export async function deleteRole({ accountId, id }) {
  const row = await customRow(accountId, id);
  const used = await queryOne("SELECT COUNT(*) AS n FROM account_members WHERE account_role_id = ? AND status <> 'removed'", [row.id]);
  if (Number(used?.n) > 0) throw AppError.conflict("Give its members another role first.");
  await execute("DELETE FROM account_roles WHERE id = ?", [row.id]);
  return { id, deleted: true };
}

export async function listMembers({ accountId }) {
  const rows = await query(
    `SELECT m.id, m.role, m.portal_role, m.status, m.title, m.joined_at, m.user_id,
            r.public_id AS role_public_id, r.name AS role_name,
            u.public_id AS user_public_id, u.email, u.avatar_url,
            TRIM(CONCAT_WS(' ', u.first_name, u.last_name)) AS name
       FROM account_members m
       JOIN users u ON u.id = m.user_id
       LEFT JOIN account_roles r ON r.id = m.account_role_id
      WHERE m.account_id = ? AND m.status <> 'removed'
      ORDER BY (m.role = 'owner') DESC, name`,
    [accountId]
  );
  return rows.map((row) => {
    const code = row.role === "owner" ? "owner" : defaultRole(row.portal_role) ? row.portal_role : defaultRoleForMemberRole(row.role);
    return {
      id: `mem_${row.id}`,
      userId: row.user_public_id,
      name: row.name || row.email,
      email: row.email,
      avatarUrl: row.avatar_url,
      title: row.title,
      status: row.status,
      joinedAt: isIso(row.joined_at),
      isOwner: row.role === "owner",
      roleId: row.role_public_id || `${DEFAULT_PREFIX}${code}`,
      roleName: row.role_name || defaultRole(code)?.name || code,
    };
  });
}

/** Give a member a role. The owner keeps Owner; nobody changes their own role. */
export async function assignRole({ accountId, categories, actorKeys, actorUserId, memberId, roleId }) {
  const numericId = Number(String(memberId).replace(/^mem_/, ""));
  const member = await queryOne("SELECT id, user_id, role FROM account_members WHERE id = ? AND account_id = ? AND status <> 'removed' LIMIT 1", [numericId, accountId]);
  if (!member) throw AppError.notFound("That member was not found.");
  if (member.role === "owner") throw AppError.forbidden("The owner's role cannot be changed.");
  if (String(member.user_id) === String(actorUserId)) throw AppError.forbidden("You cannot change your own role.");
  if (roleId === `${DEFAULT_PREFIX}owner`) throw AppError.forbidden("There is one owner per company.");

  const role = await getRole({ accountId, categories, id: roleId });
  const beyond = role.permissions.filter((key) => !actorKeys.has(key));
  if (beyond.length) throw AppError.forbidden("You cannot give a role with permissions you do not have yourself.");

  let portalRole = null;
  let accountRoleId = null;
  let memberRole;
  if (role.type === "default") {
    portalRole = roleId.slice(DEFAULT_PREFIX.length);
    memberRole = defaultRole(portalRole).memberRole;
  } else {
    const row = await queryOne("SELECT id, based_on FROM account_roles WHERE account_id = ? AND public_id = ?", [accountId, roleId]);
    accountRoleId = row.id;
    memberRole = defaultRole(row.based_on)?.memberRole ?? "viewer";
  }
  const flags = flagsFromKeys(role.permissions);
  const columns = Object.keys(flags);
  await execute(
    `UPDATE account_members SET role = ?, portal_role = ?, account_role_id = ?, ${columns.map((column) => `${column} = ?`).join(", ")}
      WHERE id = ?`,
    [memberRole, portalRole, accountRoleId, ...columns.map((column) => flags[column]), member.id]
  );
  return { memberId: `mem_${member.id}`, roleId, roleName: role.name };
}
