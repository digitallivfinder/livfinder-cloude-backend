import { query, queryOne } from "../../db/query.js";
import { loadPlatformAccess, loadAccountMemberships, loadAgentProfile } from "./rbac.js";
import { toAdminPermissions, loadPermissionUniverse } from "./adminPermissions.js";
import { frontendCategoryId } from "../../utils/categories.js";
import { isoDate } from "../../serializers/primitives.js";
import { sellerProfileRequired } from "../accounts/sellerApplication.service.js";
import { accountPackage } from "../accounts/entitlement.js";
import { readSiteStatus } from "../public/siteStatus.js";

/**
 * The session payload the frontend auth guards already read.
 *
 * Shape (unchanged from the fixture contract):
 *   { authenticated, user, account, accountCategories, personalProfile,
 *     organization, organizationMember, admin }
 */
const ACCOUNT_TYPE_MAP = {
  personal: "personal",
  lister: "personal",
  company: "organization",
  organization: "organization",
  partner: "organization",
};

/**
 * Category access is per account now (companies and individuals alike), keyed on
 * `accounts.id`. The frontend vocabulary is active/requested/rejected.
 */
async function readAccountCategories(accountId) {
  const [rows, siteStatus] = await Promise.all([
    query(
      `SELECT aca.id, aca.status, aca.requested_at, aca.reviewed_at, aca.reviewed_by_user_id,
              aca.notes, aca.created_at, aca.updated_at,
              COALESCE(c.root_category_id, c.id) AS root_category_id
         FROM account_category_access aca
         JOIN categories c ON c.id = aca.category_id
        WHERE aca.account_id = ?`,
      [accountId]
    ),
    readSiteStatus(),
  ]);
  const availability = new Map(siteStatus.categories.map((entry) => [entry.frontendId, entry.availability]));
  return rows
    .map((row) => ({
      id: `ac_${row.id}`,
      categoryId: frontendCategoryId(row.root_category_id),
      // An Off category (0089) is dropped below, so the client portal never shows it.
      availability: availability.get(frontendCategoryId(row.root_category_id)) || "live",
      status: row.status === "approved" ? "active" : row.status === "revoked" ? "rejected" : row.status,
      requestedAt: isoDate(row.requested_at),
      approvedAt: row.status === "approved" ? isoDate(row.reviewed_at) : null,
      approvedBy: row.reviewed_by_user_id ? String(row.reviewed_by_user_id) : null,
      rejectionReason: row.status === "rejected" ? row.notes || null : undefined,
      restrictions: [],
      createdAt: isoDate(row.created_at),
      updatedAt: isoDate(row.updated_at),
    }))
    .filter((entry) => entry.categoryId && entry.availability !== "off");
}

function accountState(row) {
  if (!row) return null;
  if (row.account_status === "suspended" || row.account_status === "closed") return "suspended";
  if (row.account_status === "pending") return "pending_verification";
  if (row.verification_status === "pending" || row.verification_status === "unverified") {
    // A personal account never needs verification to be usable.
    return ACCOUNT_TYPE_MAP[row.account_type_code] === "organization" ? "pending_verification" : "active";
  }
  if (row.verification_status === "rejected" || row.verification_status === "expired") return "pending_verification";
  return "active";
}

export async function serializeSession(userId, { sessionId = null, activeAccountId = null } = {}) {
  const user = await queryOne(
    `SELECT u.id, u.public_id, u.email, u.phone_e164, u.first_name, u.last_name, u.display_name, u.avatar_url,
            u.status, u.email_verified_at, u.default_account_id, u.created_at, u.updated_at,
            u.preferred_area_unit, u.preferred_distance_unit, cur.code AS preferred_currency_code
       FROM users u
       LEFT JOIN currencies cur ON cur.id = u.preferred_currency_id
      WHERE u.id = ? AND u.deleted_at IS NULL`,
    [userId]
  );
  if (!user) return null;

  const [platform, memberships, agent] = await Promise.all([
    loadPlatformAccess(userId),
    loadAccountMemberships(userId),
    loadAgentProfile(userId),
  ]);

  const membership =
    memberships.find((entry) => String(entry.account_id) === String(activeAccountId)) ||
    memberships.find((entry) => String(entry.account_id) === String(user.default_account_id)) ||
    memberships[0] ||
    null;

  const isPlatformStaff = platform.roles.length > 0;
  const accountType = membership ? ACCOUNT_TYPE_MAP[membership.account_type_code] || "personal" : null;

  let account = null;
  let organization = null;
  let organizationMember = null;
  let accountCategories = [];
  let personalProfile = null;

  if (membership) {
    const accountRow = await queryOne(
      `SELECT a.id, a.public_id, a.name, a.status, a.verification_status, a.created_at, a.updated_at, a.seller_intent,
              a.seller_type, at.code AS account_type_code
         FROM accounts a JOIN account_types at ON at.id = a.account_type_id
        WHERE a.id = ?`,
      [membership.account_id]
    );

    if (accountType === "organization") {
      const organizationRow = await queryOne(
        `SELECT id, public_id, account_id, name, legal_name, slug, status, kind, logo_url,
                verification_status, is_publicly_visible, created_at, updated_at
           FROM organizations WHERE account_id = ? AND deleted_at IS NULL LIMIT 1`,
        [membership.account_id]
      );
      if (organizationRow) {
        organization = {
          id: organizationRow.public_id,
          organizationId: String(organizationRow.id),
          accountId: accountRow?.public_id ?? String(membership.account_id),
          legalName: organizationRow.legal_name || organizationRow.name,
          displayName: organizationRow.name,
          slug: organizationRow.slug,
          kind: organizationRow.kind,
          logoUrl: organizationRow.logo_url,
          status: organizationRow.status,
          verificationStatus: organizationRow.verification_status,
          isPubliclyVisible: organizationRow.is_publicly_visible === 1,
          createdAt: isoDate(organizationRow.created_at),
          updatedAt: isoDate(organizationRow.updated_at),
        };

        accountCategories = await readAccountCategories(membership.account_id);
      }

      const memberRow = await queryOne(
        `SELECT id, account_id, user_id, role, status, title,
                can_manage_organization, can_manage_members, can_manage_listings,
                can_publish_listings, can_manage_leads, can_view_integrations,
                can_manage_billing, created_at, updated_at
           FROM account_members WHERE account_id = ? AND user_id = ? LIMIT 1`,
        [membership.account_id, userId]
      );
      if (memberRow) {
        /**
         * The capability flags `requireAccountCapability` actually enforces.
         *
         * They were never serialized, so the portal had to infer permission from the
         * role name — and a member whose per-membership flag restricts them was still
         * shown management UI that the server then refused. Hidden UI is not
         * authorization, but UI that disagrees with the boundary is its own defect.
         *
         * An owner holds every capability on their own account regardless of the
         * flags, which exist to restrict delegated members. That rule lives in
         * `requireAccountCapability`; it is mirrored here so the two cannot drift.
         */
        // The flags come from the member's portal role now (0091): `membership` carries the ones
        // its permissions amount to, which is what requireAccountCapability reads.
        const isOwner = memberRow.role === "owner";
        const can = (column) => isOwner || membership[column] === 1;

        organizationMember = {
          id: `mem_${memberRow.id}`,
          organizationId: organization?.id ?? null,
          userId: user.public_id,
          // The real role. `accountant` used to be reported as `viewer`, so an
          // accountant's finance access was indistinguishable from read-only.
          role: memberRow.role,
          title: memberRow.title,
          status: memberRow.status,
          capabilities: {
            manageOrganization: can("can_manage_organization"),
            manageMembers: can("can_manage_members"),
            manageListings: can("can_manage_listings"),
            publishListings: can("can_publish_listings"),
            manageLeads: can("can_manage_leads"),
            viewIntegrations: can("can_view_integrations"),
            manageBilling: can("can_manage_billing"),
          },
          createdAt: isoDate(memberRow.created_at),
          updatedAt: isoDate(memberRow.updated_at),
        };
      }
    } else {
      // Individuals hold real category-access rows now, same as organizations —
      // an admin can grant any category to a personal account. Migration 0040
      // backfilled the real-estate grant every lister used to get implicitly.
      accountCategories = await readAccountCategories(membership.account_id);
    }

    if (agent) {
      personalProfile = {
        id: agent.public_id,
        accountId: accountRow?.public_id ?? String(membership.account_id),
        publicSlug: agent.slug,
        bio: null,
        photoUrl: agent.photo_url,
        createdAt: isoDate(accountRow?.created_at),
        updatedAt: isoDate(accountRow?.updated_at),
      };
    }

    account = {
      id: accountRow?.public_id ?? String(membership.account_id),
      accountId: String(membership.account_id),
      name: accountRow?.name ?? null,
      accountType,
      accountTypeCode: membership.account_type_code,
      // Individual, Company or Developer (0079); null for a Member.
      sellerType: accountRow?.seller_type ?? null,
      // What the portal is for this person. A `personal` account is a Member, who cannot list.
      memberType:
        membership.account_type_code === "personal"
          ? "member"
          : accountType === "organization"
            ? "organization"
            : "personal_seller",
      // Came in through Sell with us by a social button and has not asked for approval yet.
      sellerProfileRequired:
        membership.account_type_code === "personal" && Boolean(accountRow?.seller_intent)
          ? await sellerProfileRequired(membership.account_id)
          : false,
      state: accountState({
        account_status: accountRow?.status,
        verification_status: accountRow?.verification_status,
        account_type_code: membership.account_type_code,
      }),
      // The seller's package and whether it works (0084): the portal shows only the basics, and
      // the package screen, while `active` is false. Null for a Member.
      package: membership.account_type_code === "personal" ? null : await accountPackage(membership.account_id),
      listingQuota: membership.listing_quota === null ? null : Number(membership.listing_quota),
      listingUsed: Number(membership.listing_used || 0),
      storageQuota: membership.storage_quota == null ? null : Number(membership.storage_quota),
      storageUsed: Number(membership.storage_used || 0),
      createdAt: isoDate(accountRow?.created_at),
      updatedAt: isoDate(accountRow?.updated_at),
    };
  } else if (isPlatformStaff) {
    // Platform staff hold no marketplace account. The admin guards still expect
    // an active account object, so the staff seat is represented as one.
    account = {
      id: `acct_platform_${user.public_id}`,
      accountId: null,
      name: "LivFinder Platform",
      accountType: "platform",
      accountTypeCode: "platform",
      state: "active",
      listingQuota: 0,
      listingUsed: 0,
      createdAt: isoDate(user.created_at),
      updatedAt: isoDate(user.updated_at),
    };
  }

  // A super admin resolves to the whole catalogue, so make sure it is loaded before asking.
  if (isPlatformStaff) await loadPermissionUniverse();

  const admin = isPlatformStaff
    ? {
        role: platform.roles[0],
        roles: platform.roles,
        // One vocabulary: these are the codes the server enforces, not a presentation
        // translation of them. See modules/auth/adminPermissions.js.
        permissions: toAdminPermissions([...platform.permissions], { isSuperAdmin: platform.isSuperAdmin }),
        databasePermissions: [...platform.permissions].sort(),
        // The category slice this user's roles cover. `allCategories` distinguishes
        // "unrestricted" from "restricted to nothing", which the UI has to show differently.
        categoryScope: [...(platform.scopes?.categories ?? [])].sort(),
        allCategories: platform.scopes?.allCategories ?? true,
        // Every menu key this user holds (menuPermissions.js): the sidebar and each page read
        // these, so a Cars-only role sees Cars and nothing else.
        menuPermissions: [...(platform.menuKeys ?? [])].sort(),
      }
    : null;

  return {
    authenticated: true,
    sessionId,
    user: {
      id: user.public_id,
      userId: String(user.id),
      firstName: user.first_name,
      lastName: user.last_name,
      displayName: user.display_name,
      email: user.email,
      phone: user.phone_e164 || null,
      avatarUrl: user.avatar_url,
      // What this person chose to see prices, areas and car mileage in. Null when they never chose — the
      // website then goes by where they are (see the site's display preferences).
      preferences: {
        currency: user.preferred_currency_code || null,
        areaUnit: user.preferred_area_unit || null,
        distanceUnit: user.preferred_distance_unit || null,
      },
      platformRole: isPlatformStaff ? "admin" : "client",
      emailVerified: Boolean(user.email_verified_at),
      status: user.status,
      createdAt: isoDate(user.created_at),
      updatedAt: isoDate(user.updated_at),
    },
    account,
    accounts: memberships.map((entry) => ({
      id: entry.account_public_id,
      accountId: String(entry.account_id),
      name: entry.account_name,
      accountType: ACCOUNT_TYPE_MAP[entry.account_type_code] || "personal",
      role: entry.role,
      isActive: String(entry.account_id) === String(membership?.account_id),
    })),
    accountCategories,
    personalProfile,
    organization,
    organizationMember,
    // The client portal permissions of the active account (0091, portalPermissions.js): what the
    // portal's sidebar, pages and buttons follow. Owners hold every key.
    portalAccess: membership?.portalKeys
      ? { role: membership.portalRole, categories: membership.portalCategories, permissions: [...membership.portalKeys] }
      : null,
    admin,
  };
}

export const UNAUTHENTICATED_SESSION = Object.freeze({
  authenticated: false,
  user: null,
  account: null,
  accountCategories: [],
  personalProfile: null,
  organization: null,
  organizationMember: null,
  portalAccess: null,
  admin: null,
});
