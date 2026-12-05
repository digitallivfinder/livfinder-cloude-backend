import { query } from "../../db/query.js";
import { CATEGORY_DEFINITIONS, listingTypeFor } from "../../utils/categories.js";
import {
  MEMBER_FLAGS, allPortalKeys, defaultRole, defaultRoleForMemberRole, flagsFromKeys, memberPortalKeys,
} from "./portalPermissions.js";

/**
 * What each of a user's account memberships may do in the client portal (0091,
 * portalPermissions.js), worked out once per request.
 *
 * Each membership gets:
 *   portalKeys        Set of the member's permission keys;
 *   portalRole        { kind: "default" | "custom", code | id, name };
 *   portalCategories  the company's approved categories (listing types);
 * and its seven can_* flags are replaced by the ones those keys amount to, so every
 * `requireAccountCapability` check follows the member's role. The account owner holds every key.
 */
export async function attachPortalAccess(memberships, userId) {
  if (!memberships.length) return memberships;
  const accountIds = memberships.map((membership) => membership.account_id);
  const marks = accountIds.map(() => "?").join(", ");
  const [members, categories] = await Promise.all([
    query(
      `SELECT m.account_id, m.portal_role, m.account_role_id, r.public_id AS role_public_id, r.name AS role_name
         FROM account_members m
         LEFT JOIN account_roles r ON r.id = m.account_role_id AND r.account_id = m.account_id
        WHERE m.user_id = ? AND m.account_id IN (${marks})`,
      [userId, ...accountIds]
    ),
    query(
      `SELECT aca.account_id, COALESCE(c.root_category_id, c.id) AS root_id
         FROM account_category_access aca JOIN categories c ON c.id = aca.category_id
        WHERE aca.status = 'approved' AND aca.account_id IN (${marks})`,
      accountIds
    ),
  ]);
  const customIds = [...new Set(members.map((member) => member.account_role_id).filter(Boolean))];
  const customRows = customIds.length
    ? await query(
      `SELECT role_id, permission_key FROM account_role_permissions WHERE role_id IN (${customIds.map(() => "?").join(", ")})`,
      customIds
    )
    : [];
  const keysByRole = new Map();
  for (const entry of customRows) {
    const list = keysByRole.get(String(entry.role_id)) || [];
    list.push(entry.permission_key);
    keysByRole.set(String(entry.role_id), list);
  }

  return memberships.map((membership) => {
    const member = members.find((entry) => String(entry.account_id) === String(membership.account_id)) || {};
    const types = [...new Set(categories
      .filter((entry) => String(entry.account_id) === String(membership.account_id))
      .map((entry) => listingTypeFor(entry.root_id))
      .filter(Boolean))];
    let keys;
    let portalRole;
    if (membership.role === "owner") {
      keys = allPortalKeys(types);
      portalRole = { kind: "default", code: "owner", name: "Owner" };
    } else if (member.account_role_id && member.role_public_id) {
      keys = memberPortalKeys({ customKeys: keysByRole.get(String(member.account_role_id)) || [], categories: types });
      portalRole = { kind: "custom", id: member.role_public_id, name: member.role_name };
    } else {
      const code = defaultRole(member.portal_role) && member.portal_role !== "owner" ? member.portal_role : defaultRoleForMemberRole(membership.role);
      keys = memberPortalKeys({ roleCode: code, categories: types });
      portalRole = { kind: "default", code, name: defaultRole(code)?.name ?? code };
    }
    const flags = membership.role === "owner" ? Object.fromEntries(MEMBER_FLAGS.map((flag) => [flag, 1])) : flagsFromKeys(keys);
    return { ...membership, ...flags, portalKeys: new Set(keys), portalRole, portalCategories: types };
  });
}

/** Whether the membership holds a portal key. */
export function holdsPortalKey(membership, key) {
  return Boolean(membership?.portalKeys?.has(key));
}

/**
 * Which records a member may see on a category page (`listings` or `leads`), as SQL: the
 * categories where they hold View, the whole company where they also hold All records, only their
 * own records (`own(alias)`) elsewhere. `rootColumn` is the row's root category column.
 * Matches nothing when the member views no category.
 */
export function categoryRecordsClause(membership, pageId, { rootColumn, own }) {
  const allRoots = [];
  const ownRoots = [];
  for (const type of membership?.portalCategories ?? []) {
    const rootId = CATEGORY_DEFINITIONS.find((definition) => definition.listingType === type)?.rootId;
    if (!rootId || !holdsPortalKey(membership, `${type}:${pageId}:${pageId}:view`)) continue;
    (holdsPortalKey(membership, `${type}:${pageId}:${pageId}:all`) ? allRoots : ownRoots).push(rootId);
  }
  const parts = [];
  const params = [];
  if (allRoots.length) {
    parts.push(`${rootColumn} IN (${allRoots.map(() => "?").join(", ")})`);
    params.push(...allRoots);
  }
  if (ownRoots.length && own) {
    parts.push(`(${rootColumn} IN (${ownRoots.map(() => "?").join(", ")}) AND ${own.sql})`);
    params.push(...ownRoots, ...own.params);
  }
  return parts.length ? { sql: `(${parts.join(" OR ")})`, params } : { sql: "1 = 0", params: [] };
}

/** The listing type of a root category id. */
export const typeOfRoot = (rootId) => listingTypeFor(rootId);

/**
 * The agent a member is limited to on a company page (Dashboard, Inquiries, Viewings, Offers,
 * Messages) without its All records key, or null when they see the whole company. A member
 * without an agent profile gets 0, which matches nothing: failing closed.
 */
export function ownAgentFor(req, tabPage) {
  const membership = req.auth?.activeMembership;
  if (!membership || membership.role === "owner") return null;
  const [tab, pageId] = tabPage.split(":");
  if (holdsPortalKey(membership, `${tab}:${pageId}:${pageId}:all`)) return null;
  return req.auth.agent?.id ?? 0;
}
