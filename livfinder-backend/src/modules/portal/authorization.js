import { queryOne } from "../../db/query.js";
import { AppError } from "../../utils/errors.js";
import { hasPlatformPermission } from "../auth/rbac.js";
import { listingTypeFor } from "../../utils/categories.js";
import { holdsPortalKey } from "./portalAccess.js";

/**
 * Resource-level authorization for listings.
 *
 * A portal caller reaches a listing through their *account*, never through a
 * guessed id: the listing's account_id must match the caller's active account.
 * Platform staff take the separate permission path. This is the only place the
 * check exists, so no route can forget it.
 */
export async function assertListingAccess(req, identifier, action = "view") {
  if (!req.auth?.user) throw AppError.unauthorized();

  const listing = await queryOne(
    `SELECT id, public_id, reference, account_id, organization_id, agent_id, created_by_user_id,
            status, moderation_status, rejection_reason, root_category_id, category_id, purpose_id, slug,
            canonical_path, title
       FROM listings
      WHERE (public_id = ? OR reference = ? OR (id = ? AND ? > 0))
        AND deleted_at IS NULL
      LIMIT 1`,
    [
      String(identifier),
      String(identifier),
      /^\d+$/.test(String(identifier)) ? Number(identifier) : 0,
      /^\d+$/.test(String(identifier)) ? 1 : 0,
    ]
  );
  if (!listing) throw AppError.notFound("That listing was not found.");

  const platformCode = action === "view" ? "listings.view" : action === "moderate" ? "listings.moderate" : "listings.edit";
  if (hasPlatformPermission(req.auth.platform, platformCode)) return listing;

  const membership = req.auth.activeMembership;
  if (!membership || String(membership.account_id) !== String(listing.account_id)) {
    // Deliberately 404, not 403: confirming the listing exists would leak the
    // existence of another account's inventory.
    throw AppError.notFound("That listing was not found.");
  }

  // The member's role, per category (portalPermissions.js): View to see it, All records for one
  // that is not theirs, and the action's own key to change it (see listingActionKey).
  const type = listingTypeFor(listing.root_category_id);
  if (!type || !holdsPortalKey(membership, `${type}:listings:listings:view`)) throw AppError.notFound("That listing was not found.");
  const mine = (req.auth.agent && String(listing.agent_id) === String(req.auth.agent.id))
    || String(listing.created_by_user_id) === String(req.auth.user.id);
  if (!mine && !holdsPortalKey(membership, `${type}:listings:listings:all`)) {
    if (action === "view") throw AppError.notFound("That listing was not found.");
    throw AppError.forbidden("That listing is assigned to another agent.");
  }
  if (action !== "view") assertListingAction(req, listing, action);
  return listing;
}

/**
 * A listing action's key (portalPermissions.js): `edit` and `delete` (archive) on the Listings
 * row, `media` for photos and files, `assign` for its agent, and the status actions `submit`,
 * `offline`, `sold`, `restore`.
 */
export function listingActionKey(type, action) {
  if (action === "media") return `${type}:listings:media:edit`;
  if (action === "assign") return `${type}:listings:assign:edit`;
  if (["submit", "offline", "sold", "restore"].includes(action)) return `${type}:listings:status:${action}`;
  return `${type}:listings:listings:${action}`;
}

/** Throws unless the member's role holds the action on this listing's category. Owners hold all. */
export function assertListingAction(req, listing, action) {
  const membership = req.auth?.activeMembership;
  if (!membership) return;
  const type = listingTypeFor(listing.root_category_id);
  if (!holdsPortalKey(membership, listingActionKey(type, action))) {
    throw AppError.forbidden("Your role does not allow this on these listings.");
  }
}

/** The status action a change from `from` to `to` is: Submit, Take offline, Mark sold, Restore or Archive. */
export function statusAction(from, to) {
  if (to === "pending_review" || to === "active") return "submit";
  if (to === "sold" || to === "rented") return "sold";
  if (to === "archived") return "delete";
  if (to === "draft" && from === "archived") return "restore";
  return "offline";
}

/**
 * The agent an agent-role member is limited to, or null for owners and managers. An agent-role
 * member without an agent profile gets 0, which matches nothing: failing closed, not open.
 */
export function restrictedAgentId(req) {
  const membership = req.auth?.activeMembership;
  if (!membership || membership.role === "owner") return null;
  // Leads → All records in any of the company's categories widens the lead workspace; the lead
  // list and each lead are further limited per category (portalAccess.categoryRecordsClause).
  const wide = (membership.portalCategories ?? []).some((type) => holdsPortalKey(membership, `${type}:leads:leads:all`));
  return wide ? null : req.auth.agent?.id ?? 0;
}

/** The organization behind the caller's active account, or a 403. */
export function requireOrganizationId(req) {
  const organizationId = req.auth?.activeMembership?.organization_id;
  if (!organizationId) throw AppError.forbidden("This account is not linked to an organization.");
  return organizationId;
}

export function requireAccountId(req) {
  const accountId = req.auth?.activeAccountId;
  if (!accountId) throw AppError.forbidden("This account cannot use the client portal.");
  return accountId;
}

/** Ownership check for any table carrying an account_id. */
export async function assertAccountOwned(req, table, identifier, { column = "public_id" } = {}) {
  const allowedTables = new Set([
    "saved_searches", "collections", "inquiries", "bookings", "offers", "reviews",
    "conversations", "listings", "agents", "organizations",
  ]);
  if (!allowedTables.has(table)) throw new TypeError(`ownership check not defined for ${table}`);

  const row = await queryOne(`SELECT * FROM ${table} WHERE ${column} = ? LIMIT 1`, [identifier]);
  if (!row) throw AppError.notFound();

  const accountId = req.auth?.activeAccountId;
  const userId = req.auth?.user?.id;
  const organizationId = req.auth?.activeMembership?.organization_id;

  const owned =
    (row.account_id && String(row.account_id) === String(accountId)) ||
    (row.user_id && String(row.user_id) === String(userId)) ||
    (row.organization_id && String(row.organization_id) === String(organizationId));

  if (!owned) throw AppError.notFound();
  return row;
}
