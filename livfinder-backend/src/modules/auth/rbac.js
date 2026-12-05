import { query, queryOne } from "../../db/query.js";
import { attachPortalAccess } from "../portal/portalAccess.js";
import { ALL_CATEGORIES, allMenuPermissionKeys, menuKeysFromCodes, unlockedByMenuKeys } from "../admin/menuPermissions.js";

/**
 * Platform (admin) permissions, resolved from user_roles → each role's grants.
 * super_admin is treated as holding every permission so a new permission code
 * does not silently lock the platform owner out.
 *
 * Two kinds of role (2026-12-05, menuPermissions.js):
 *   - saved with menu permissions (`roles.menu_permissions_at`): its keys are the truth; the route
 *     codes and their categories follow from what the keys unlock;
 *   - saved before: its `role_permissions` codes and `role_scopes` categories, as always, with
 *     the menu keys worked out from them — so an old role behaves exactly as it did.
 *
 * The result carries, besides the codes:
 *   menuKeys          every menu key the user holds (per-page and per-category checks);
 *   categoriesByCode  code → Set of categories, or ALL_CATEGORIES;
 *   scopes            the union of categories, kept for callers that do not name a permission.
 */
export async function loadPlatformAccess(userId) {
  const roleRows = await query(
    `SELECT r.id, r.code, r.menu_permissions_at
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id AND r.scope = 'platform'
      WHERE ur.user_id = ?
        AND (ur.expires_at IS NULL OR ur.expires_at > NOW(3))`,
    [userId]
  );
  const roles = [...new Set(roleRows.map((row) => row.code))];
  const isSuperAdmin = roles.includes("super_admin");
  const roleIds = roleRows.map((row) => Number(row.id));

  const [codeRows, scopeRows, keyRows] = roleIds.length
    ? await Promise.all([
        query(
          `SELECT rp.role_id, p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
            WHERE rp.role_id IN (${roleIds.map(() => "?").join(", ")})`,
          roleIds
        ),
        query(
          `SELECT role_id, scope_value FROM role_scopes
            WHERE scope_type = 'category' AND role_id IN (${roleIds.map(() => "?").join(", ")})`,
          roleIds
        ),
        query(
          `SELECT role_id, permission_key FROM role_menu_permissions
            WHERE role_id IN (${roleIds.map(() => "?").join(", ")})`,
          roleIds
        ),
      ])
    : [[], [], []];

  const byRole = (rows, field) => rows.reduce((map, row) => {
    const list = map.get(Number(row.role_id)) || [];
    list.push(row[field]);
    map.set(Number(row.role_id), list);
    return map;
  }, new Map());
  const codesByRole = byRole(codeRows, "code");
  const scopesByRole = byRole(scopeRows, "scope_value");
  const keysByRole = byRole(keyRows, "permission_key");

  const permissions = new Set();
  const categoriesByCode = new Map();
  const menuKeys = new Set();
  const grant = (code, categories) => {
    permissions.add(code);
    const current = categoriesByCode.get(code);
    if (current === ALL_CATEGORIES) return;
    if (categories === ALL_CATEGORIES) categoriesByCode.set(code, ALL_CATEGORIES);
    else categoriesByCode.set(code, new Set([...(current || []), ...categories]));
  };

  for (const roleRow of roleRows) {
    const roleId = Number(roleRow.id);
    if (roleRow.menu_permissions_at) {
      const keys = keysByRole.get(roleId) || [];
      keys.forEach((key) => menuKeys.add(key));
      const unlocked = unlockedByMenuKeys(keys);
      for (const code of unlocked.codes) grant(code, unlocked.categoriesByCode.get(code));
    } else {
      // A role with no category rows is unrestricted — restriction is opted into.
      const scope = scopesByRole.get(roleId);
      const categories = scope?.length ? new Set(scope) : null;
      const codes = codesByRole.get(roleId) || [];
      for (const code of codes) grant(code, categories ?? ALL_CATEGORIES);
      menuKeysFromCodes(codes, categories).forEach((key) => menuKeys.add(key));
    }
  }

  const everyCategory = isSuperAdmin || [...categoriesByCode.values()].some((value) => value === ALL_CATEGORIES);
  const categories = new Set(
    [...categoriesByCode.values()].filter((value) => value !== ALL_CATEGORIES).flatMap((value) => [...value])
  );

  return {
    roles,
    permissions,
    isSuperAdmin,
    menuKeys: isSuperAdmin ? new Set(allMenuPermissionKeys()) : menuKeys,
    categoriesByCode,
    scopes: { categories, allCategories: everyCategory || categories.size === 0 },
  };
}

/** Whether the user holds a menu key (super admin holds every one). */
export function hasMenuPermission(access, key) {
  if (!access) return false;
  if (access.isSuperAdmin) return true;
  return access.menuKeys?.has(key) ?? false;
}

/**
 * Whether `code` holds in `category`: the category is in the code's set, or the code holds in
 * every category. A code the user does not hold holds nowhere.
 */
export function hasPermissionInCategory(access, code, category) {
  if (!access) return false;
  if (access.isSuperAdmin) return true;
  const categories = access.categoriesByCode?.get(code);
  if (!categories) return false;
  return categories === ALL_CATEGORIES || categories.has(String(category));
}

export async function allPermissionCodes() {
  const rows = await query("SELECT code FROM permissions ORDER BY code");
  return rows.map((row) => row.code);
}

/**
 * Account memberships for a user, already resolved to a permission set by
 * v_account_permissions. One indexed read, no role join at request time.
 */
export async function loadAccountMemberships(userId) {
  const memberships = await query(
    `SELECT vp.account_id,
            vp.role,
            vp.membership_status,
            vp.account_type_code,
            vp.account_status,
            vp.verification_status,
            vp.organization_id,
            vp.can_manage_organization,
            vp.can_manage_members,
            vp.can_manage_listings,
            vp.can_publish_listings,
            vp.can_manage_leads,
            vp.can_view_integrations,
            vp.can_manage_billing,
            a.name  AS account_name,
            a.slug  AS account_slug,
            a.public_id AS account_public_id,
            a.listing_quota,
            a.listing_used,
            a.storage_quota,
            a.storage_used
       FROM v_account_permissions vp
       JOIN accounts a ON a.id = vp.account_id
      WHERE vp.user_id = ?
      ORDER BY (vp.role = 'owner') DESC, a.id ASC`,
    [userId]
  );
  // An applicant's company exists before it is approved. Until the account becomes a company
  // type it is not theirs to act as, and nothing they do may be filed under it.
  // Each membership's portal permissions (0091): its role's keys, and the can_* flags they amount to.
  return attachPortalAccess(memberships.map((membership) =>
    ["personal", "lister"].includes(membership.account_type_code) ? { ...membership, organization_id: null } : membership
  ), userId);
}

export async function loadAgentProfile(userId) {
  return queryOne(
    `SELECT id, public_id, organization_id, display_name, slug, photo_url, status, is_publicly_visible
       FROM agents
      WHERE user_id = ? AND deleted_at IS NULL
      LIMIT 1`,
    [userId]
  );
}

export function hasPlatformPermission(access, code) {
  if (!access) return false;
  if (access.isSuperAdmin) return true;
  return access.permissions.has(code);
}

/** Any one of the listed codes is enough. */
export function hasAnyPlatformPermission(access, codes) {
  return codes.some((code) => hasPlatformPermission(access, code));
}

export const ACCOUNT_CAPABILITIES = Object.freeze([
  "can_manage_organization",
  "can_manage_members",
  "can_manage_listings",
  "can_publish_listings",
  "can_manage_leads",
  "can_view_integrations",
  "can_manage_billing",
]);
