import { isMenuPermissionKey, unlockedByMenuKeys } from "./menuPermissions.js";
import { amenityLookupSlug } from "../search/realEstateCatalogue.js";
import { refreshCountersForReview } from "../reviews/reviews.service.js";
import { z } from "zod";
import env from "../../config/env.js";
import logger from "../../config/logger.js";
import { queueEmail } from "../email/send.js";
import { query, queryOne, queryValue, execute } from "../../db/query.js";
import { withTransaction } from "../../db/transaction.js";
import { AppError } from "../../utils/errors.js";
import { randomToken, ulid } from "../../utils/ids.js";
import { slugify } from "../../utils/slug.js";
import { resolveCategory } from "../../utils/categories.js";
import { changeListingStatus, softDeleteListing, syncAccountListingUsageForListing } from "../listings/listings.service.js";
import { refreshListingSearch, recordStatusChange } from "../listings/listings.repository.js";
import { htmlToBlocks } from "../../serializers/editorial.js";
import { callProcedure } from "../../db/query.js";
import { optionalPhone, splitPhone } from "../../utils/phone.js";
import { sanitizeDescription } from "../../utils/richText.js";
import { getAssetByPublicId } from "../media/media.service.js";
import { INTERNAL_USER_STATUSES } from "./internalUserStatus.js";
import { issueToken } from "../auth/auth.service.js";
import { hashPassword } from "../auth/passwords.js";
import { revokeAllSessions } from "../auth/sessions.js";
import { publishApplicationImages } from "../accounts/verification.service.js";
import { notifyListingModeration, notifyVerificationDecision } from "../system/notifications.service.js";
import { assignPlanToAccount, cancelScheduledPlanChange, schedulePlanChange } from "../accounts/accounts.service.js";
import { approveRevision, closeOpenRevision, rejectRevision } from "../listings/listingRevisions.service.js";
import { approveProjectRevision, closeOpenProjectRevision, rejectProjectRevision } from "../projects/projectRevisions.service.js";
import { ADDON_CODES, disableAddon, enableAddon, listAccountAddons, syncPlanSubscribers, upsertPlanAddons } from "../accounts/addons.service.js";
import { DEVELOPMENTS_ROOT_ID, assertSellerTypeAllowsCategory, sellerTypeAllowsCategory, sellerTypeFor } from "../accounts/sellerType.js";
import { accountPackage, setFreeAccess } from "../accounts/entitlement.js";

/**
 * Admin write operations.
 *
 * Every one of these is a real business action with a status history or audit
 * row behind it — approving a listing writes to `listing_status_history`,
 * verifying an organisation resolves the `verification_request`, and so on.
 */

/* -------------------------------------------------------------------------- */
/* Listing moderation                                                          */
/* -------------------------------------------------------------------------- */

export const moderateListingSchema = z.object({
  // approve_changes / reject_changes decide a live listing's pending revision (0060); on a live
  // listing with one open, plain approve / reject mean the same.
  decision: z.enum(["approve", "reject", "flag", "unpublish", "archive", "feature", "unfeature", "approve_changes", "reject_changes"]),
  reason: z.string().trim().max(500).optional(),
  note: z.string().trim().max(1000).optional(),
  // Field-level issues sent back with rejected changes: { title: "Remove the phone number." }
  fields: z.record(z.string().max(80), z.string().trim().max(500)).optional(),
});

export async function moderateListing({ identifier, decision, reason, note, fields, userId }) {
  const listing = await queryOne(
    `SELECT id, public_id, reference, title, status, moderation_status, is_featured,
            account_id, organization_id, agent_id, pending_revision_id
       FROM listings WHERE (public_id = ? OR reference = ?) AND deleted_at IS NULL LIMIT 1`,
    [identifier, identifier]
  );
  if (!listing) throw AppError.notFound("That listing was not found.");

  const onRevision =
    decision === "approve_changes" ||
    decision === "reject_changes" ||
    (listing.status === "active" && listing.pending_revision_id && (decision === "approve" || decision === "reject"));
  if (onRevision) {
    const result = decision.startsWith("approve")
      ? await approveRevision({ listingId: listing.id, userId })
      : await rejectRevision({ listingId: listing.id, userId, reason: reason || note, fields });
    return { id: listing.public_id, status: listing.status, changes: result.status };
  }

  if (decision === "feature" || decision === "unfeature") {
    await execute("UPDATE listings SET is_featured = ? WHERE id = ?", [decision === "feature" ? 1 : 0, listing.id]);
    await refreshListingSearch(listing.id);
    return { id: listing.public_id, featured: decision === "feature" };
  }

  if (decision === "approve") {
    await withTransaction(async (connection) => {
      await execute(
        `UPDATE listings
            SET status = 'active', moderation_status = 'approved', rejection_reason = NULL,
                published_at = COALESCE(published_at, NOW(3)),
                expires_at = COALESCE(expires_at, DATE_ADD(NOW(3), INTERVAL 90 DAY)),
                unpublished_by_platform_at = NULL
          WHERE id = ?`,
        [listing.id],
        connection
      );
      // Approving the whole listing reviewed every change in it (0060).
      await closeOpenRevision(listing.id, connection);
      await recordStatusChange(
        { listingId: listing.id, fromStatus: listing.status, toStatus: "active", userId, reason: note || "approved" },
        connection
      );
      // Approving e.g. an archived listing takes an allowance slot again.
      await syncAccountListingUsageForListing(listing.id, connection);
      await execute(
        "UPDATE moderation_queue SET status = 'approved', reviewed_by_user_id = ?, reviewed_at = NOW(3), decision_note = ? WHERE subject_type = 'listing' AND subject_id = ? AND status = 'pending'",
        [userId, note || null, listing.id],
        connection
      );
    });
    await refreshListingSearch(listing.id);
    // The owner has no other way to learn the outcome — a rejected listing simply stops
    // appearing, and the reason is the only actionable part of the decision.
    await notifyListingModeration({ listing, decision, reason: note });
    return { id: listing.public_id, status: "approved" };
  }

  if (decision === "reject") {
    if (!reason) throw AppError.validation("Some information is invalid.", { reason: "Give a reason for the rejection." });
    await withTransaction(async (connection) => {
      await execute(
        "UPDATE listings SET status = 'rejected', moderation_status = 'rejected', rejection_reason = ? WHERE id = ?",
        [reason, listing.id],
        connection
      );
      await recordStatusChange(
        { listingId: listing.id, fromStatus: listing.status, toStatus: "rejected", userId, reason },
        connection
      );
      await syncAccountListingUsageForListing(listing.id, connection);
      await execute(
        "UPDATE moderation_queue SET status = 'rejected', reviewed_by_user_id = ?, reviewed_at = NOW(3), decision_note = ? WHERE subject_type = 'listing' AND subject_id = ? AND status = 'pending'",
        [userId, reason, listing.id],
        connection
      );
    });
    await refreshListingSearch(listing.id);
    await notifyListingModeration({ listing, decision, reason });
    return { id: listing.public_id, status: "rejected" };
  }

  if (decision === "flag") {
    await execute("UPDATE listings SET moderation_status = 'flagged' WHERE id = ?", [listing.id]);
    await notifyListingModeration({ listing, decision, reason: note });
    return { id: listing.public_id, status: "flagged" };
  }

  const toStatus = decision === "archive" ? "archived" : "withdrawn";
  await changeListingStatus({ listing, toStatus, reason: reason || note, userId, byPlatform: true });
  // LivFinder taking a listing down is not the owner closing it: its page stops being served
  // (v_reachable_listings, 0062) until it is approved again.
  if (decision === "unpublish") {
    await execute("UPDATE listings SET unpublished_by_platform_at = NOW(3) WHERE id = ?", [listing.id]);
  }
  await notifyListingModeration({ listing, decision, reason: reason || note });
  return { id: listing.public_id, status: toStatus };
}

export async function deleteAdminListing({ identifier, userId }) {
  const listing = await queryOne(
    "SELECT id, public_id, status FROM listings WHERE (public_id = ? OR reference = ?) AND deleted_at IS NULL",
    [identifier, identifier]
  );
  if (!listing) throw AppError.notFound("That listing was not found.");
  await softDeleteListing({ listing, userId });
  return { id: listing.public_id, deleted: true };
}

/* -------------------------------------------------------------------------- */
/* Verification and account state                                              */
/* -------------------------------------------------------------------------- */

export const verificationDecisionSchema = z
  .object({
    decision: z.enum(["approve", "reject", "request_changes"]),
    note: z.string().trim().max(1000).optional(),
    reason: z.string().trim().max(500).optional(),
  })
  // The applicant is emailed this text, so a refusal without it tells them nothing.
  .superRefine((body, context) => {
    if (body.decision === "reject" && !body.reason) {
      context.addIssue({ code: "custom", path: ["reason"], message: "Give the reason for rejecting." });
    }
    if (body.decision === "request_changes" && !body.note) {
      context.addIssue({ code: "custom", path: ["note"], message: "Say what needs to change." });
    }
  });

export async function decideVerification({ subjectType, identifier, decision, note, reason, userId, silent = false }) {
  const table = subjectType === "organization" ? "organizations" : subjectType === "agent" ? "agents" : "accounts";
  const subject = await queryOne(`SELECT id, public_id, verification_status FROM ${table} WHERE public_id = ? LIMIT 1`, [identifier]);
  if (!subject) throw AppError.notFound("That record was not found.");

  const status = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "in_review";
  const request = await queryOne(
    `SELECT id, payload FROM verification_requests
      WHERE subject_type = ? AND subject_id = ? AND status IN ('pending','in_review') ORDER BY id DESC LIMIT 1`,
    [subjectType, subject.id]
  );
  if (!request) throw AppError.conflict("This application has already been decided.");
  const payload = typeof request.payload === "string" ? JSON.parse(request.payload) : request.payload;
  // A Member applying to sell stays a working Member until approval, whatever the decision.
  const memberApplication = payload?.application ?? null;
  // A later review of someone already approved settles the request. It does not take them down.
  const staysLive = subject.verification_status === "verified" && decision !== "approve";

  await withTransaction(async (connection) => {
    await execute(
      `UPDATE verification_requests
          SET status = ?, reviewed_by_user_id = ?, reviewed_at = NOW(3),
              decision_notes = ?, rejection_reason = ?
        WHERE subject_type = ? AND subject_id = ? AND status IN ('pending','in_review')`,
      [status, userId, note || null, decision === "reject" ? reason || null : null, subjectType, subject.id],
      connection
    );

    if (staysLive) {
      // The request above carries the decision.
    } else if (subjectType === "organization") {
      await execute(
        `UPDATE organizations
            SET verification_status = ?, verified_at = ?, status = ?, is_publicly_visible = ?
          WHERE id = ?`,
        [
          decision === "approve" ? "verified" : decision === "reject" ? "rejected" : "pending",
          decision === "approve" ? new Date() : null,
          decision === "approve" ? "active" : "pending",
          decision === "approve" ? 1 : 0,
          subject.id,
        ],
        connection
      );
      // The account behind the organisation moves with it.
      if (!memberApplication || decision === "approve") {
        await execute(
          `UPDATE accounts a JOIN organizations o ON o.account_id = a.id
              SET a.verification_status = ?, a.status = ?, a.verified_at = ?
            WHERE o.id = ?`,
          [
            decision === "approve" ? "verified" : decision === "reject" ? "rejected" : "pending",
            decision === "approve" ? "active" : "pending",
            decision === "approve" ? new Date() : null,
            subject.id,
          ],
          connection
        );
      }
    } else if (subjectType === "agent") {
      // Only the badge: an agent is already working for their company, and a rejected or
      // returned document must not take them offline (the company decides that).
      await execute(
        "UPDATE agents SET verification_status = ?, verified_at = ? WHERE id = ?",
        [
          decision === "approve" ? "verified" : decision === "reject" ? "rejected" : "pending",
          decision === "approve" ? new Date() : null,
          subject.id,
        ],
        connection
      );
    } else if (memberApplication && decision !== "approve") {
      // Nothing to change on the account; the request above carries the decision.
    } else {
      await execute(
        "UPDATE accounts SET verification_status = ?, verified_at = ?, status = ? WHERE id = ?",
        [
          decision === "approve" ? "verified" : decision === "reject" ? "rejected" : "pending",
          decision === "approve" ? new Date() : null,
          decision === "approve" ? "active" : "pending",
          subject.id,
        ],
        connection
      );
    }
  });

  if (decision === "approve" && subjectType !== "agent") {
    await applyApproval({ subjectType, subjectId: subject.id, requestId: request.id, payload, memberApplication, userId });
  }
  // `silent`: the approval that completes an account staff created; there was no application.
  if (!silent) await tellApplicant({ subjectType, subjectId: subject.id, decision, note, reason });
  return { id: subject.public_id, decision, status };
}

/** An individual's work follows them into the company: listings, profile, leads and bookings. */
async function moveAccountToOrganization({ accountId, organizationId }) {
  for (const table of ["inquiries", "bookings", "leads"]) {
    await execute(`UPDATE ${table} SET organization_id = ? WHERE account_id = ? AND organization_id IS NULL`, [organizationId, accountId]);
  }
  await execute(
    `UPDATE agents ag JOIN accounts a ON a.owner_user_id = ag.user_id
        SET ag.organization_id = ? WHERE a.id = ? AND ag.organization_id IS NULL`,
    [organizationId, accountId]
  );
  const listings = await query("SELECT id FROM listings WHERE account_id = ? AND organization_id IS NULL AND deleted_at IS NULL", [accountId]);
  await execute("UPDATE listings SET organization_id = ? WHERE account_id = ? AND organization_id IS NULL", [organizationId, accountId]);
  for (const listing of listings) await refreshListingSearch(listing.id);
  await execute(
    `UPDATE organizations o
        SET o.listing_count = (SELECT COUNT(*) FROM listings l WHERE l.organization_id = o.id AND l.deleted_at IS NULL),
            o.active_listing_count = (SELECT COUNT(*) FROM listings l WHERE l.organization_id = o.id AND l.deleted_at IS NULL AND l.status = 'active'),
            o.agent_count = (SELECT COUNT(*) FROM agents ag WHERE ag.organization_id = o.id AND ag.deleted_at IS NULL)
      WHERE o.id = ?`,
    [organizationId]
  );
}

/** What approval unlocks: the chosen category, and for a Member the seller account itself. */
async function applyApproval({ subjectType, subjectId, requestId, payload, memberApplication, userId }) {
  const accountId =
    subjectType === "organization"
      ? await queryValue("SELECT account_id FROM organizations WHERE id = ?", [subjectId])
      : subjectId;
  // What the seller is: an Individual, a Company or a Developer (from the business type applied with).
  // Read from the account itself, so re-verifying an existing company never makes it an individual.
  const kind = await queryValue("SELECT kind FROM organizations WHERE account_id = ? AND deleted_at IS NULL LIMIT 1", [accountId]);
  const sellerType = sellerTypeFor({ accountTypeCode: kind ? "company" : "lister", organizationKind: kind });
  await execute("UPDATE accounts SET seller_type = ? WHERE id = ?", [sellerType, accountId]);
  if (memberApplication) {
    const typeCode = memberApplication === "organization" ? "company" : "lister";
    await execute(
      `UPDATE accounts a JOIN account_types t ON t.code = ?
          SET a.account_type_id = t.id, a.listing_quota = GREATEST(COALESCE(a.listing_quota, 0), t.default_listing_quota)
        WHERE a.id = ?`,
      [typeCode, accountId]
    );
    if (subjectType === "organization") await moveAccountToOrganization({ accountId, organizationId: subjectId });
  }
  // The advisor profile was drafted hidden until this decision; approval is what publishes it.
  if (subjectType === "account") {
    await execute(
      `UPDATE agents ag JOIN accounts a ON a.owner_user_id = ag.user_id
          SET ag.status = 'active', ag.verification_status = 'verified', ag.verified_at = NOW(3), ag.is_publicly_visible = 1
        WHERE a.id = ? AND ag.deleted_at IS NULL`,
      [accountId]
    );
  }
  await publishApplicationImages({ requestId, accountId, organizationId: subjectType === "organization" ? subjectId : null });
  // A developer always gets Developments; any category its type may not hold is not granted.
  const category = sellerType === "developer" ? resolveCategory(DEVELOPMENTS_ROOT_ID) : resolveCategory(payload?.categoryId);
  if (!category || !sellerTypeAllowsCategory(sellerType, category.rootId)) return;
  await execute(
    `INSERT INTO account_category_access (account_id, category_id, status, listing_used, requested_at, reviewed_at, reviewed_by_user_id, created_at)
     VALUES (?, ?, 'approved', 0, NOW(3), NOW(3), ?, NOW(3))
     ON DUPLICATE KEY UPDATE status = 'approved', reviewed_at = NOW(3), reviewed_by_user_id = VALUES(reviewed_by_user_id)`,
    [accountId, category.rootId, userId]
  );
}

/** The verification page promises an email. A failure here must not undo the decision. */
async function tellApplicant({ subjectType, subjectId, decision, note, reason }) {
  try {
    const detail = decision === "reject" ? reason : decision === "request_changes" ? note : null;
    // An agent profile reviewed on its own: its login (if it has one) hears the decision.
    if (subjectType === "agent") {
      const agent = await queryOne("SELECT u.id, u.email, u.display_name FROM agents ag JOIN users u ON u.id = ag.user_id WHERE ag.id = ?", [subjectId]);
      if (agent?.email) {
        await queueEmail({ template: "applications.decision", to: agent.email, toName: agent.display_name, userId: agent.id, data: { decision, detail, sellerType: "individual", agentProfile: true } });
      }
      return;
    }
    const applicant = await queryOne(
      subjectType === "organization"
        ? `SELECT u.id AS user_id, u.email, u.display_name, a.id AS account_id, a.seller_type FROM organizations o
             JOIN accounts a ON a.id = o.account_id JOIN users u ON u.id = a.owner_user_id WHERE o.id = ?`
        : `SELECT u.id AS user_id, u.email, u.display_name, a.id AS account_id, a.seller_type FROM accounts a JOIN users u ON u.id = a.owner_user_id WHERE a.id = ?`,
      [subjectId]
    );
    if (!applicant) return;
    await queueEmail({
      template: "applications.decision",
      to: applicant.email,
      toName: applicant.display_name,
      userId: applicant.user_id,
      accountId: applicant.account_id,
      data: { decision, detail, sellerType: applicant.seller_type || (subjectType === "organization" ? "company" : "individual"), agentProfile: subjectType === "account" },
    });
    await notifyVerificationDecision({
      accountId: applicant.account_id,
      organizationId: subjectType === "organization" ? subjectId : null,
      decision,
      reason: detail,
    });
  } catch (error) {
    logger.error({ err: error, subjectType, subjectId }, "verification decision could not be sent");
  }
}

export const accountStateSchema = z.object({
  status: z.enum(["active", "pending", "suspended", "archived", "closed", "inactive", "draft"]),
  reason: z.string().trim().max(500).optional(),
});

export const companyPasswordResetSchema = z.object({
  method: z.enum(["link", "temporary"]),
  recipient: z.enum(["owner", "company"]).default("owner"),
});

/**
 * A company owner who cannot get in. A stored password is a one-way hash, so nobody can read it:
 * the owner gets a link, or the admin is shown a new password once. That one is never stored or
 * logged, and the owner is told it happened. Staff logins are out of reach of this screen.
 */
export async function resetCompanyPassword({ identifier, method, recipient, ip }) {
  const owner = await queryOne(
    `SELECT u.id, u.email, u.status, o.public_id, o.name AS company_name, o.email AS company_email,
            (SELECT COUNT(*) FROM user_roles ur JOIN roles r ON r.id = ur.role_id AND r.scope = 'platform'
              WHERE ur.user_id = u.id) AS staff_roles
       FROM organizations o
       JOIN accounts a ON a.id = o.account_id
       JOIN users u ON u.id = a.owner_user_id AND u.deleted_at IS NULL
      WHERE (o.public_id = ? OR o.slug = ?) AND o.deleted_at IS NULL LIMIT 1`,
    [identifier, identifier]
  );
  if (!owner) throw AppError.notFound("That company has no owner login.");
  if (Number(owner.staff_roles) > 0) throw AppError.forbidden("This owner is LivFinder staff. Use their own password reset.");
  if (owner.status === "banned") throw AppError.conflict("This owner's login is banned.");

  if (method === "link") {
    const sentTo = recipient === "company" ? owner.company_email : owner.email;
    if (!sentTo) throw AppError.validation("Some information is invalid.", { recipient: "This company has no email address." });
    const token = await issueToken({ userId: owner.id, purpose: "password_reset", target: owner.email, ip });
    await queueEmail({
      template: "auth.password_reset_support",
      to: sentTo,
      userId: recipient === "company" ? null : owner.id,
      data: { companyName: owner.company_name, url: `${env.FRONTEND_URL}/reset-password?token=${encodeURIComponent(token)}` },
    });
    return { method, sentTo, userId: owner.id };
  }

  const temporaryPassword = `Lf-${randomToken(12).replace(/[^a-zA-Z0-9]/g, "")}-7a`;
  await withTransaction(async (connection) => {
    await execute(
      "UPDATE users SET password_hash = ?, password_updated_at = NOW(3), failed_login_count = 0, locked_until = NULL WHERE id = ?",
      [await hashPassword(temporaryPassword), owner.id],
      connection
    );
    await execute(
      "UPDATE user_tokens SET consumed_at = NOW(3) WHERE user_id = ? AND purpose = 'password_reset' AND consumed_at IS NULL",
      [owner.id],
      connection
    );
    await revokeAllSessions(owner.id, connection);
  });
  await queueEmail({ template: "auth.password_reset_temporary", to: owner.email, userId: owner.id, data: {} });
  return { method, temporaryPassword, sentTo: null, userId: owner.id };
}

export async function setOrganizationState({ identifier, status, reason, userId }) {
  const organization = await queryOne("SELECT id, public_id, account_id FROM organizations WHERE public_id = ? LIMIT 1", [identifier]);
  if (!organization) throw AppError.notFound("That company was not found.");
  const allowed = new Set(["draft", "pending", "active", "suspended", "archived"]);
  if (!allowed.has(status)) throw AppError.badRequest("Unsupported status for a company.");

  await withTransaction(async (connection) => {
    await execute(
      "UPDATE organizations SET status = ?, is_publicly_visible = ? WHERE id = ?",
      [status, status === "active" ? 1 : 0, organization.id],
      connection
    );
    if (organization.account_id) {
      await execute(
        "UPDATE accounts SET status = ? WHERE id = ?",
        [status === "active" ? "active" : status === "suspended" ? "suspended" : status === "archived" ? "closed" : "pending", organization.account_id],
        connection
      );
    }
    // Suspending a company must take its listings off the marketplace.
    if (status !== "active") {
      await execute(
        "UPDATE listings SET status = 'withdrawn' WHERE organization_id = ? AND status = 'active'",
        [organization.id],
        connection
      );
    }
  });
  await callProcedure("sp_refresh_listing_search", [null]);
  return { id: organization.public_id, status };
}

export async function setAgentState({ identifier, status, reason, userId }) {
  const agent = await queryOne("SELECT id, public_id FROM agents WHERE public_id = ? LIMIT 1", [identifier]);
  if (!agent) throw AppError.notFound("That agent was not found.");
  const allowed = new Set(["draft", "pending", "active", "inactive", "suspended"]);
  if (!allowed.has(status)) throw AppError.badRequest("Unsupported status for an agent.");
  await execute(
    "UPDATE agents SET status = ?, is_publicly_visible = ? WHERE id = ?",
    [status, status === "active" ? 1 : 0, agent.id]
  );
  await callProcedure("sp_refresh_listing_search", [null]);
  return { id: agent.public_id, status };
}

/**
 * Two access-management rules the admin UI shows as disabled menu items. They are enforced here
 * because the UI is only presentation: an admin who crafts the request by hand must hit the same
 * wall. Both protect against locking the platform out of its own back office.
 *
 *  - An admin cannot move their own account out of `active` (self-lockout).
 *  - The last active Super Administrator cannot be deactivated, nor have the role taken away,
 *    while no other active Super Administrator exists.
 *
 * `nextRoleIds` is only supplied by the internal-user editor; a status change passes it as null.
 */
/**
 * Resolved by code, not assumed to be id 1. `roles.code` is the stable identifier; the id is
 * whatever the seed loader assigned, and the two only agree by coincidence.
 */
let superAdminRoleId = null;
async function getSuperAdminRoleId(connection) {
  if (superAdminRoleId != null) return superAdminRoleId;
  superAdminRoleId = await queryValue("SELECT id FROM roles WHERE code = 'super_admin' LIMIT 1", [], connection);
  return superAdminRoleId;
}

async function assertAccessChangeAllowed({ targetUserId, actingUserId, nextStatus, nextRoleIds }, connection) {
  const isSelf = actingUserId != null && String(targetUserId) === String(actingUserId);
  const leavesActive = nextStatus != null && nextStatus !== "active";

  if (isSelf && leavesActive) {
    throw AppError.forbidden("You cannot change your own account status. Ask another administrator to do it.");
  }

  const superAdminId = await getSuperAdminRoleId();
  const losesSuperAdmin = Array.isArray(nextRoleIds) && !nextRoleIds.map(Number).includes(Number(superAdminId));
  if (!leavesActive && !losesSuperAdmin) return;

  const isSuperAdmin = await queryValue(
    `SELECT 1 FROM user_roles ur JOIN users u ON u.id = ur.user_id
      WHERE ur.user_id = ? AND ur.role_id = ? AND u.status = 'active' AND u.deleted_at IS NULL LIMIT 1`,
    [targetUserId, superAdminId],
    connection
  );
  if (!isSuperAdmin) return;

  const otherActive = await queryValue(
    `SELECT COUNT(*) FROM user_roles ur JOIN users u ON u.id = ur.user_id
      WHERE ur.role_id = ? AND ur.user_id <> ? AND u.status = 'active' AND u.deleted_at IS NULL`,
    [superAdminId, targetUserId],
    connection
  );
  if (Number(otherActive) > 0) return;

  throw AppError.conflict(
    "This is the only active Super Administrator. Assign Super Administrator to another account before changing this one."
  );
}

/**
 * Ends every live session for a user and forces a fresh sign-in.
 *
 * Bumping `session_epoch` is what actually does it: `resolveSession` compares the session's
 * stored epoch against the user's, so every issued cookie stops resolving at once — including
 * ones on devices nobody has access to. Revoking the rows as well is belt and braces, and it
 * gives the session list something honest to show.
 *
 * The password is left alone. Invalidating credentials and invalidating sessions are different
 * remedies, and conflating them means "sign this person out" also locks them out.
 */
export async function resetUserAccess({ identifier, actorUserId }) {
  const user = await queryOne(
    "SELECT id, public_id, display_name FROM users WHERE (public_id = ? OR email = ?) AND deleted_at IS NULL LIMIT 1",
    [identifier, identifier]
  );
  if (!user) throw AppError.notFound("That user was not found.");

  let revoked = 0;
  await withTransaction(async (connection) => {
    await execute("UPDATE users SET session_epoch = session_epoch + 1 WHERE id = ?", [user.id], connection);
    const result = await execute(
      "UPDATE user_sessions SET revoked_at = NOW(3) WHERE user_id = ? AND revoked_at IS NULL",
      [user.id],
      connection
    );
    revoked = result.affectedRows ?? 0;
    // Outstanding password-reset and verification links are invalidated too: an unused link
    // is a live credential, and "reset this person's access" has to mean all of it.
    await execute(
      "UPDATE user_tokens SET consumed_at = NOW(3) WHERE user_id = ? AND consumed_at IS NULL AND expires_at > NOW(3)",
      [user.id],
      connection
    ).catch(() => {});
  });

  return { id: user.public_id, sessionsRevoked: revoked, actorUserId };
}

export async function setUserState({ identifier, status, reason, userId }) {
  const user = await queryOne("SELECT id, public_id FROM users WHERE public_id = ? AND deleted_at IS NULL LIMIT 1", [identifier]);
  if (!user) throw AppError.notFound("That user was not found.");
  const allowed = new Set(["active", "suspended", "banned", "closed", "pending_verification"]);
  if (!allowed.has(status)) throw AppError.badRequest("Unsupported status for a user.");
  await assertAccessChangeAllowed({ targetUserId: user.id, actingUserId: userId, nextStatus: status, nextRoleIds: null });
  await withTransaction(async (connection) => {
    await execute(
      "UPDATE users SET status = ?, suspended_reason = ? WHERE id = ?",
      [status, status === "suspended" || status === "banned" ? reason || null : null, user.id],
      connection
    );
    // Suspension ends every live session immediately.
    if (status !== "active") {
      await execute("UPDATE users SET session_epoch = session_epoch + 1 WHERE id = ?", [user.id], connection);
      await execute("UPDATE user_sessions SET revoked_at = NOW(3) WHERE user_id = ? AND revoked_at IS NULL", [user.id], connection);
    }
  });
  return { id: user.public_id, status };
}

/* -------------------------------------------------------------------------- */
/* Category access                                                             */
/* -------------------------------------------------------------------------- */

export const categoryAccessSchema = z.object({
  categoryId: z.string().trim().min(1).max(40),
  decision: z.enum(["approve", "reject", "revoke"]),
  note: z.string().trim().max(1000).optional(),
  listingQuota: z.coerce.number().int().min(0).max(100000).optional().nullable(),
});

/**
 * Grant, reject or revoke a category for one account — a company or an
 * individual. The caller resolves `accountId` from an organisation public id or
 * a user public id; every category (Real Estate Developments included) is a row
 * in `account_category_access`.
 */
async function resolveAccountId({ accountId, organizationPublicId, userPublicId }) {
  if (accountId) return Number(accountId);
  if (organizationPublicId) {
    return queryValue("SELECT account_id FROM organizations WHERE public_id = ? AND deleted_at IS NULL LIMIT 1", [organizationPublicId]);
  }
  if (userPublicId) {
    return queryValue(
      `SELECT am.account_id
         FROM users u
         JOIN account_members am ON am.user_id = u.id AND am.role = 'owner' AND am.status = 'active'
        WHERE u.public_id = ? AND u.deleted_at IS NULL
        LIMIT 1`,
      [userPublicId]
    );
  }
  return null;
}

export async function decideCategoryAccess({ accountId, organizationPublicId, userPublicId, categoryId, decision, note, listingQuota, userId, silent = false }) {
  const resolvedAccountId = await resolveAccountId({ accountId, organizationPublicId, userPublicId });
  if (!resolvedAccountId) throw AppError.notFound("That account was not found.");
  accountId = resolvedAccountId;
  const definition = resolveCategory(categoryId);
  if (!definition) throw AppError.validation("Some information is invalid.", { categoryId: "Unknown category." });

  // Developments are for developer accounts only; the account type decides (sellerType.js).
  if (decision === "approve") await assertSellerTypeAllowsCategory(accountId, definition.rootId);

  const status = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "revoked";
  const result = await execute(
    `UPDATE account_category_access aca
       JOIN categories c ON c.id = aca.category_id
        SET aca.status = ?, aca.reviewed_at = NOW(3), aca.reviewed_by_user_id = ?,
            aca.notes = ?, aca.listing_quota = COALESCE(?, aca.listing_quota)
      WHERE aca.account_id = ? AND COALESCE(c.root_category_id, c.id) = ?`,
    [status, userId, note || null, listingQuota ?? null, accountId, definition.rootId]
  );
  if (!result.affectedRows) {
    await execute(
      `INSERT INTO account_category_access
         (account_id, category_id, status, listing_quota, listing_used, requested_at,
          reviewed_at, reviewed_by_user_id, notes, created_at)
       VALUES (?, ?, ?, ?, 0, NOW(3), NOW(3), ?, ?, NOW(3))`,
      [accountId, definition.rootId, status, listingQuota ?? null, userId, note || null]
    );
  }
  const withdrawn = decision === "revoke" ? await withdrawCategoryListings({ accountId, rootCategoryId: definition.rootId, userId }) : 0;
  // `silent`: part of creating the account (admin Add Company / Individual), where the set-up
  // email is the only message the owner should get.
  if (!silent && (decision === "approve" || decision === "reject")) {
    const { emailCategoryAccessDecision } = await import("../email/events.js");
    await emailCategoryAccessDecision({ accountId, categoryName: definition.label ?? definition.name ?? definition.frontendId, approved: decision === "approve", note, listingQuota });
  }
  return { accountId: String(accountId), categoryId: definition.frontendId, status, listingsWithdrawn: withdrawn };
}

/**
 * Revoking a category withdraws the account's live and waiting listings in it. Withdrawn is
 * the owner's rule (2026-10-29): off search and lists, the page still working at its URL and in
 * the sitemap (0062). Drafts stay drafts; they cannot be submitted without the category.
 */
async function withdrawCategoryListings({ accountId, rootCategoryId, userId }) {
  const listings = await query(
    `SELECT id, public_id, status, account_id, root_category_id FROM listings
      WHERE account_id = ? AND root_category_id = ? AND deleted_at IS NULL AND status IN ('active', 'pending_review')`,
    [accountId, rootCategoryId]
  );
  for (const listing of listings) {
    await changeListingStatus({ listing, toStatus: "withdrawn", reason: "Category access removed", userId, byPlatform: true });
  }
  return listings.length;
}

/* -------------------------------------------------------------------------- */
/* Leads                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The admin Leads screen speaks a pipeline vocabulary (new / qualified / follow-up / viewing /
 * closed / lost); the table stores a coarse `status` plus a stage. Both are accepted here: a
 * screen value becomes the status + stage the Leads summary counts it under (admin.crm.js
 * leadSummary), so the tab a lead is moved to is the tab it then appears in.
 */
const SCREEN_LEAD_STATUS = {
  new: { status: "open", stageType: "new" },
  qualified: { status: "open", stageType: "qualified" },
  "follow-up": { status: "open", stageType: "contacted" },
  viewing: { status: "open", stageType: "proposal" },
  closed: { status: "won", stageType: "won" },
  lost: { status: "lost", stageType: "lost" },
};

export const leadUpdateSchema = z.object({
  status: z
    .enum(["open", "won", "lost", "disqualified", "archived", "new", "qualified", "follow-up", "viewing", "closed"])
    .optional(),
  stageId: z.coerce.number().int().positive().optional(),
  ownerAgentId: z.string().max(64).nullable().optional(),
  // The edit drawer offered "medium"; the column's word for it is "normal".
  priority: z
    .enum(["low", "normal", "medium", "high", "urgent"])
    .transform((value) => (value === "medium" ? "normal" : value))
    .optional(),
  note: z.string().trim().max(2000).optional(),
});

export async function updateAdminLead({ identifier, payload, userId }) {
  const lead = await queryOne(
    `SELECT id, public_id, pipeline_id, stage_id, stage_type, status, organization_id, contact_id, primary_listing_id
       FROM leads WHERE (public_id = ? OR reference = ?) AND deleted_at IS NULL`,
    [identifier, identifier]
  );
  if (!lead) throw AppError.notFound("That lead was not found.");

  const screen = SCREEN_LEAD_STATUS[payload.status];
  const status = screen ? screen.status : payload.status;

  await withTransaction(async (connection) => {
    const assignments = ["last_activity_at = NOW(3)"];
    const params = [];
    if (status) {
      assignments.push("status = ?");
      params.push(status);
      assignments.push(status === "open" ? "closed_at = NULL" : "closed_at = COALESCE(closed_at, NOW(3))");
    }
    if (payload.priority) {
      assignments.push("priority = ?");
      params.push(payload.priority);
    }
    let stage = null;
    if (payload.stageId) {
      stage = await queryOne("SELECT id, stage_type FROM lead_pipeline_stages WHERE id = ?", [payload.stageId], connection);
      if (!stage) throw AppError.validation("Some information is invalid.", { stageId: "Unknown stage." });
    } else if (screen) {
      stage = await queryOne(
        `SELECT id, stage_type FROM lead_pipeline_stages
          WHERE stage_type = ? AND is_active = 1 AND (pipeline_id = ? OR ? IS NULL)
          ORDER BY pipeline_id = ? DESC, sort_order ASC LIMIT 1`,
        [screen.stageType, lead.pipeline_id, lead.pipeline_id, lead.pipeline_id],
        connection
      );
    }
    if (stage && stage.id !== lead.stage_id) {
      assignments.push("stage_id = ?", "stage_type = ?", "stage_entered_at = NOW(3)");
      params.push(stage.id, stage.stage_type);
      // Real columns are `reason` / `created_at` (+ the from/to stage types); this used to write
      // `note` / `changed_at`, which do not exist, so every stage change from the admin 500'd.
      await execute(
        `INSERT INTO lead_stage_history
           (lead_id, from_stage_id, to_stage_id, from_stage_type, to_stage_type, changed_by_user_id, changed_by, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'user', ?, NOW(3))`,
        [lead.id, lead.stage_id, stage.id, lead.stage_type, stage.stage_type, userId, payload.note ? payload.note.slice(0, 300) : null],
        connection
      );
    }
    if (payload.ownerAgentId !== undefined) {
      const agent = payload.ownerAgentId
        ? await queryOne("SELECT id FROM agents WHERE public_id = ? AND deleted_at IS NULL", [payload.ownerAgentId], connection)
        : null;
      if (payload.ownerAgentId && !agent) {
        throw AppError.validation("Some information is invalid.", { ownerAgentId: "That agent was not found." });
      }
      assignments.push("owner_agent_id = ?", "assigned_at = NOW(3)", "assignment_method = 'manual'", "reassignment_count = reassignment_count + 1");
      params.push(agent?.id ?? null);
    }
    await execute(`UPDATE leads SET ${assignments.join(", ")} WHERE id = ?`, [...params, lead.id], connection);

    if (payload.note) {
      // `activities` needs its polymorphic subject and uses `subject_line` / `user_id`; this wrote
      // `subject` / `created_by_user_id` (neither exists) and no subject, so every admin note 500'd.
      await execute(
        `INSERT INTO activities
           (public_id, organization_id, subject_type, subject_id, lead_id, contact_id,
            activity_type, direction, subject_line, body, user_id, occurred_at, created_at, updated_at)
         VALUES (?, COALESCE(?, (SELECT organization_id FROM listings WHERE id = ?)), 'lead', ?, ?, ?,
                 'note', 'internal', 'Admin note', ?, ?, NOW(3), NOW(3), NOW(3))`,
        [ulid(), lead.organization_id, lead.primary_listing_id, lead.id, lead.id, lead.contact_id, payload.note, userId],
        connection
      );
    }
  });

  return { id: lead.public_id, updated: true };
}

/* -------------------------------------------------------------------------- */
/* Reviews and reports                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Livfinder's say over a review (owner, 2026-11-26): hide it from the public page, show it again, or
 * delete it. Approving or rejecting a new review is the reviewed company's decision, in its portal.
 * "archive" / "restore" are the older names for hide / unhide.
 */
export const reviewModerationSchema = z.object({
  decision: z.enum(["hide", "unhide", "archive", "restore"]),
  note: z.string().trim().max(1000).optional(),
});

export async function moderateReview({ identifier, decision, note, userId }) {
  const review = await queryOne("SELECT id, public_id, status, published_at FROM reviews WHERE public_id = ? AND deleted_at IS NULL", [identifier]);
  if (!review) throw AppError.notFound("That review was not found.");
  const hide = decision === "hide" || decision === "archive";
  // `reviews.status` is enum('pending','published','rejected','hidden','flagged'): hidden is "archived"
  // on the admin screen. Unhiding puts back what the company had decided: published if it ever was,
  // otherwise waiting for the company again.
  const status = hide ? "hidden" : review.published_at ? "published" : "pending";
  if (!hide && review.status !== "hidden") throw new AppError("Only a hidden review can be shown again.", { status: 409, code: "REVIEW_NOT_HIDDEN" });
  await execute(
    "UPDATE reviews SET status = ?, moderation_note = ?, moderated_by_user_id = ?, moderated_at = NOW(3) WHERE id = ?",
    [status, note || null, userId, review.id]
  );
  await refreshCountersForReview(review.id);
  return { id: review.public_id, status: status === "hidden" ? "archived" : status };
}

/** Deletes a review for good from every page (kept in the database as deleted, for the audit trail). */
export async function deleteReview({ identifier, userId }) {
  const review = await queryOne("SELECT id, public_id FROM reviews WHERE public_id = ? AND deleted_at IS NULL", [identifier]);
  if (!review) throw AppError.notFound("That review was not found.");
  await execute("UPDATE reviews SET deleted_at = NOW(3), moderated_by_user_id = ?, moderated_at = NOW(3) WHERE id = ?", [userId, review.id]);
  await refreshCountersForReview(review.id);
  return { id: review.public_id, deleted: true };
}

/** The stored `reports.resolution` vocabulary, published to the admin UI. */
export const REPORT_RESOLUTIONS = Object.freeze([
  "no_action", "content_removed", "content_edited", "listing_unpublished",
  "account_warned", "account_suspended", "account_banned", "escalated_legal",
]);

export const reportActionSchema = z.object({
  // `triage` moves a report into review without touching its assignment. Without it
  // the admin's "Start Review" button had to send `assign` with no assignee, which
  // cleared whoever was already on the report.
  action: z.enum(["assign", "triage", "resolve", "dismiss", "escalate", "reopen", "note"]),
  assignToUserId: z.string().max(64).optional(),
  // `reports.resolution` is an enum. This accepted any string up to 60 characters, so
  // the admin's own resolution list ("Content corrected", "Warning issued") was
  // rejected by MySQL and every Resolve returned 500.
  resolution: z.enum(REPORT_RESOLUTIONS).optional(),
  note: z.string().trim().max(1000).optional(),
  priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
});

export async function actOnReport({ identifier, payload, userId }) {
  const report = await queryOne(
    "SELECT id, public_id, status, assigned_to_user_id FROM reports WHERE public_id = ? OR reference = ? LIMIT 1",
    [identifier, identifier]
  );
  if (!report) throw AppError.notFound("That report was not found.");

  // `reports.status` is enum('new','triaged','in_review','escalated','resolved',
  // 'dismissed','duplicate'). Reopening wrote "open", which is not one of them: under
  // STRICT_TRANS_TABLES that is an error, so the Reopen action could only ever fail.
  // A reopened report goes back to the queue as `triaged` — it has been looked at.
  const nextStatus = {
    assign: "in_review",
    triage: "in_review",
    resolve: "resolved",
    dismiss: "dismissed",
    escalate: "escalated",
    reopen: "triaged",
    note: report.status,
  }[payload.action];

  await withTransaction(async (connection) => {
    const assignments = ["status = ?"];
    const params = [nextStatus];
    if (payload.priority) {
      assignments.push("priority = ?");
      params.push(payload.priority);
    }
    if (payload.action === "assign") {
      const assignee = payload.assignToUserId
        ? await queryOne("SELECT id FROM users WHERE public_id = ? AND deleted_at IS NULL", [payload.assignToUserId], connection)
        : null;
      if (payload.assignToUserId && !assignee) {
        throw AppError.validation("Some information is invalid.", { assignToUserId: "That user was not found." });
      }
      assignments.push("assigned_to_user_id = ?", "assigned_at = NOW(3)");
      params.push(assignee?.id ?? null);
    }
    if (payload.action === "resolve" || payload.action === "dismiss") {
      // A dismissal is by definition "nothing was done to the content"; the reason for
      // it belongs in the note. Resolving without naming an outcome means the same.
      assignments.push("resolution = ?", "resolution_note = ?", "resolved_by_user_id = ?", "resolved_at = NOW(3)");
      params.push(payload.action === "dismiss" ? "no_action" : payload.resolution || "no_action", payload.note || null, userId);
    }
    await execute(`UPDATE reports SET ${assignments.join(", ")} WHERE id = ?`, [...params, report.id], connection);

    /**
     * `report_actions.action_type` is its own enum, in the past tense:
     * created/assigned/unassigned/status_changed/priority_changed/note_added/
     * escalated/resolved/dismissed/reopened/content_actioned.
     *
     * The request verb was inserted verbatim — "assign", "resolve", "note" — and not
     * one of those is a member. Under STRICT_TRANS_TABLES MySQL rejects the row, the
     * transaction rolls back, and the request 500s: every admin report action failed,
     * for every action, since the endpoint was written.
     */
    const actionType = {
      assign: payload.assignToUserId ? "assigned" : "unassigned",
      triage: "status_changed",
      resolve: "resolved",
      dismiss: "dismissed",
      escalate: "escalated",
      reopen: "reopened",
      note: "note_added",
    }[payload.action];

    await execute(
      `INSERT INTO report_actions (report_id, action_type, from_value, to_value, note, actor_user_id, is_internal, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, NOW(3))`,
      [report.id, actionType, report.status, nextStatus, payload.note || null, userId],
      connection
    );
  });

  return { id: report.public_id, status: nextStatus };
}

/* -------------------------------------------------------------------------- */
/* Editorial                                                                   */
/* -------------------------------------------------------------------------- */

export const articleSchema = z.object({
  title: z.string().trim().min(3).max(255),
  slug: z.string().trim().max(280).optional(),
  excerpt: z.string().trim().max(600).optional().or(z.literal("")),
  contentHtml: z.string().max(500_000).optional().or(z.literal("")),
  postType: z.enum(["article", "guide", "news", "market_report", "press_release", "interview", "video", "case_study"]).optional(),
  status: z.enum(["draft", "in_review", "scheduled", "published", "archived"]).optional(),
  visibility: z.enum(["public", "members", "private"]).optional(),
  authorId: z.string().max(40).optional().nullable(),
  coverImageAssetId: z.string().max(40).optional().nullable(),
  coverImageAlt: z.string().trim().max(255).optional(),
  readingTimeMinutes: z.coerce.number().int().min(1).max(600).optional(),
  isFeatured: z.boolean().optional(),
  scheduledFor: z.string().max(40).optional().nullable(),
  categories: z.array(z.string().max(180)).max(10).optional(),
  topics: z.array(z.string().max(180)).max(10).optional(),
  tags: z.array(z.string().max(180)).max(30).optional(),
  destinations: z.array(z.string().max(180)).max(10).optional(),
  seoTitle: z.string().trim().max(255).optional().or(z.literal("")),
  seoDescription: z.string().trim().max(500).optional().or(z.literal("")),
  seoKeywords: z.string().trim().max(500).optional().or(z.literal("")),
  // An absolute URL (a story first published elsewhere) or empty for the article's own URL.
  canonicalUrl: z.string().trim().url().max(700).optional().or(z.literal("")),
  ogImageUrl: z.string().trim().url().max(700).optional().or(z.literal("")),
  indexable: z.boolean().optional(),
  faq: z
    .array(z.object({ question: z.string().trim().min(3).max(300), answer: z.string().trim().min(1).max(2000) }))
    .max(20)
    .optional(),
});

/** FAQ rows with both halves filled, or null when there are none. */
const faqJson = (faq) => (faq?.length ? JSON.stringify(faq) : null);

async function uniquePostSlug(base, excludeId, connection) {
  const root = slugify(base) || "article";
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = attempt === 0 ? root : `${root}-${attempt + 1}`;
    const taken = await queryValue(
      "SELECT id FROM posts WHERE slug = ? AND (? = 0 OR id <> ?) LIMIT 1",
      [candidate, excludeId ? 1 : 0, excludeId || 0],
      connection
    );
    if (!taken) return candidate;
  }
  return `${root}-${Date.now()}`;
}

async function syncPostTerms({ postId, payload, connection }) {
  const groups = [
    ["category", payload.categories],
    ["topic", payload.topics],
    ["tag", payload.tags],
    ["destination", payload.destinations],
  ].filter(([, values]) => Array.isArray(values));
  if (!groups.length) return;

  for (const [taxonomy, values] of groups) {
    await execute(
      `DELETE pt FROM post_terms pt JOIN editorial_terms t ON t.id = pt.term_id
        WHERE pt.post_id = ? AND t.taxonomy = ?`,
      [postId, taxonomy],
      connection
    );
    for (const value of values) {
      let term = await queryOne(
        "SELECT id FROM editorial_terms WHERE taxonomy = ? AND (slug = ? OR name = ?) LIMIT 1",
        [taxonomy, slugify(value), value],
        connection
      );
      if (!term && taxonomy === "tag") {
        // Tags are authored freely; categories and topics are curated and must
        // already exist.
        const created = await execute(
          "INSERT INTO editorial_terms (taxonomy, name, slug, post_count, created_at) VALUES ('tag', ?, ?, 0, NOW(3))",
          [value, slugify(value)],
          connection
        );
        term = { id: created.insertId };
      }
      if (term) {
        await execute("INSERT IGNORE INTO post_terms (post_id, term_id) VALUES (?, ?)", [postId, term.id], connection);
      }
    }
  }
}

export async function createArticle({ payload, userId }) {
  const publicId = ulid();
  const postId = await withTransaction(async (connection) => {
    const slug = await uniquePostSlug(payload.slug || payload.title, null, connection);
    const author = payload.authorId
      ? await queryOne("SELECT id FROM authors WHERE public_id = ? LIMIT 1", [payload.authorId], connection)
      : null;
    const cover = payload.coverImageAssetId
      ? await queryOne("SELECT url FROM media_assets WHERE public_id = ? AND deleted_at IS NULL", [payload.coverImageAssetId], connection)
      : null;

    const status = payload.status || "draft";
    const result = await execute(
      `INSERT INTO posts
         (public_id, author_id, post_type, title, slug, excerpt, body, body_format,
          cover_image_url, cover_image_alt, reading_time_minutes, status, visibility,
          published_at, scheduled_for, is_featured, seo_title, seo_description, seo_keywords,
          canonical_url, og_image_url, is_indexable, faq, created_by_user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'html', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
      [
        publicId,
        author?.id ?? null,
        payload.postType || "article",
        payload.title,
        slug,
        payload.excerpt || null,
        payload.contentHtml || null,
        cover?.url ?? null,
        payload.coverImageAlt || null,
        payload.readingTimeMinutes ?? estimateReadingTime(payload.contentHtml),
        status,
        payload.visibility || "public",
        status === "published" ? new Date() : null,
        payload.scheduledFor ? new Date(payload.scheduledFor) : null,
        payload.isFeatured ? 1 : 0,
        payload.seoTitle || null,
        payload.seoDescription || null,
        payload.seoKeywords || null,
        // Empty = the article's own URL; only a story first published elsewhere sets one.
        payload.canonicalUrl || null,
        payload.ogImageUrl || null,
        payload.indexable === false ? 0 : 1,
        faqJson(payload.faq),
        userId,
      ],
      connection
    );
    await syncPostTerms({ postId: result.insertId, payload, connection });
    return result.insertId;
  });
  return { id: publicId, postId: String(postId) };
}

function estimateReadingTime(html) {
  if (!html) return 3;
  const words = htmlToBlocks(html)
    .map((block) => (block.text || (block.items || []).join(" ") || ""))
    .join(" ")
    .split(/\s+/).length;
  return Math.max(1, Math.round(words / 220));
}

export async function updateArticle({ identifier, payload, userId }) {
  const post = await queryOne("SELECT id, public_id, status, slug FROM posts WHERE public_id = ? AND deleted_at IS NULL", [identifier]);
  if (!post) throw AppError.notFound("That article was not found.");

  await withTransaction(async (connection) => {
    const assignments = [];
    const params = [];
    const set = (column, value) => {
      assignments.push(`${column} = ?`);
      params.push(value);
    };
    if (payload.title !== undefined) set("title", payload.title);
    if (payload.slug !== undefined) set("slug", await uniquePostSlug(payload.slug, post.id, connection));
    if (payload.excerpt !== undefined) set("excerpt", payload.excerpt || null);
    if (payload.contentHtml !== undefined) {
      set("body", payload.contentHtml || null);
      set("body_format", "html");
      if (payload.readingTimeMinutes === undefined) set("reading_time_minutes", estimateReadingTime(payload.contentHtml));
    }
    if (payload.postType !== undefined) set("post_type", payload.postType);
    if (payload.visibility !== undefined) set("visibility", payload.visibility);
    if (payload.readingTimeMinutes !== undefined) set("reading_time_minutes", payload.readingTimeMinutes);
    if (payload.isFeatured !== undefined) set("is_featured", payload.isFeatured ? 1 : 0);
    if (payload.scheduledFor !== undefined) set("scheduled_for", payload.scheduledFor ? new Date(payload.scheduledFor) : null);
    if (payload.seoTitle !== undefined) set("seo_title", payload.seoTitle || null);
    if (payload.seoDescription !== undefined) set("seo_description", payload.seoDescription || null);
    if (payload.seoKeywords !== undefined) set("seo_keywords", payload.seoKeywords || null);
    if (payload.canonicalUrl !== undefined) set("canonical_url", payload.canonicalUrl || null);
    if (payload.ogImageUrl !== undefined) set("og_image_url", payload.ogImageUrl || null);
    if (payload.indexable !== undefined) set("is_indexable", payload.indexable ? 1 : 0);
    if (payload.faq !== undefined) set("faq", faqJson(payload.faq));
    if (payload.coverImageAssetId !== undefined) {
      const cover = payload.coverImageAssetId
        ? await queryOne("SELECT url FROM media_assets WHERE public_id = ? AND deleted_at IS NULL", [payload.coverImageAssetId], connection)
        : null;
      set("cover_image_url", cover?.url ?? null);
    }
    if (payload.coverImageAlt !== undefined) set("cover_image_alt", payload.coverImageAlt || null);
    if (payload.authorId !== undefined) {
      const author = payload.authorId
        ? await queryOne("SELECT id FROM authors WHERE public_id = ? LIMIT 1", [payload.authorId], connection)
        : null;
      set("author_id", author?.id ?? null);
    }
    if (payload.status !== undefined) {
      set("status", payload.status);
      if (payload.status === "published") set("published_at", new Date());
    }
    if (assignments.length) {
      await execute(`UPDATE posts SET ${assignments.join(", ")} WHERE id = ?`, [...params, post.id], connection);
    }
    await syncPostTerms({ postId: post.id, payload, connection });
  });

  return { id: post.public_id, updated: true };
}

export async function setArticleStatus({ identifier, status, userId }) {
  const post = await queryOne("SELECT id, public_id FROM posts WHERE public_id = ? AND deleted_at IS NULL", [identifier]);
  if (!post) throw AppError.notFound("That article was not found.");
  await execute(
    `UPDATE posts SET status = ?, published_at = IF(? = 'published', COALESCE(published_at, NOW(3)), published_at) WHERE id = ?`,
    [status, status, post.id]
  );
  return { id: post.public_id, status };
}

export async function deleteArticle({ identifier }) {
  const result = await execute("UPDATE posts SET deleted_at = NOW(3), status = 'archived' WHERE public_id = ? AND deleted_at IS NULL", [identifier]);
  if (!result.affectedRows) throw AppError.notFound("That article was not found.");
  return { id: identifier, deleted: true };
}

/* -------------------------------------------------------------------------- */
/* Media                                                                       */
/* -------------------------------------------------------------------------- */

export const mediaUpdateSchema = z.object({
  // The library shows the original file name as the title, so that is what a title edit renames.
  title: z.string().trim().min(1).max(255).optional(),
  altText: z.string().trim().max(255).optional(),
  caption: z.string().trim().max(500).optional(),
  credit: z.string().trim().max(255).optional(),
  folder: z.string().trim().max(500).optional().nullable(),
});

export async function updateMediaAsset({ identifier, payload }) {
  const asset = await queryOne("SELECT id, public_id FROM media_assets WHERE public_id = ? AND deleted_at IS NULL", [identifier]);
  if (!asset) throw AppError.notFound("That media item was not found.");
  const folder = payload.folder
    ? await queryOne("SELECT id FROM media_folders WHERE path = ? LIMIT 1", [payload.folder])
    : null;
  await execute(
    `UPDATE media_assets
        SET original_file_name = COALESCE(?, original_file_name),
            alt_text = COALESCE(?, alt_text), caption = COALESCE(?, caption),
            credit = COALESCE(?, credit), folder_id = COALESCE(?, folder_id)
      WHERE id = ?`,
    [payload.title ?? null, payload.altText ?? null, payload.caption ?? null, payload.credit ?? null, folder?.id ?? null, asset.id]
  );
  return { id: asset.public_id, updated: true };
}

export async function archiveMediaAsset({ identifier }) {
  const asset = await queryOne(
    "SELECT id, public_id, reference_count FROM media_assets WHERE public_id = ? AND deleted_at IS NULL",
    [identifier]
  );
  if (!asset) throw AppError.notFound("That media item was not found.");
  // An asset still attached to a listing is not deletable; that would leave a
  // gallery pointing at nothing.
  if (Number(asset.reference_count) > 0) {
    throw AppError.conflict("That file is still used by a listing. Remove it there first.");
  }
  await execute("UPDATE media_assets SET deleted_at = NOW(3) WHERE id = ?", [asset.id]);
  return { id: asset.public_id, archived: true };
}

/* -------------------------------------------------------------------------- */
/* Locations, categories, roles and internal users                             */
/* -------------------------------------------------------------------------- */

export const locationSchema = z.object({
  name: z.string().trim().min(1).max(180),
  slug: z.string().trim().max(180).optional(),
  level: z.enum(["country", "state", "city", "district", "community", "sub_community"]),
  parentId: z.union([z.string(), z.number()]).optional().nullable(),
  status: z.enum(["active", "inactive", "draft"]).optional(),
  latitude: z.coerce.number().min(-90).max(90).optional().nullable(),
  longitude: z.coerce.number().min(-180).max(180).optional().nullable(),
  isCoreMarket: z.boolean().optional(),
});

export async function createLocation({ payload, userId }) {
  return withTransaction(async (connection) => {
    let parent = null;
    if (payload.parentId) {
      parent = await queryOne(
        "SELECT id, level, depth, country_id, state_id, city_id, community_id FROM locations WHERE public_id = ? OR id = ? LIMIT 1",
        [String(payload.parentId), /^\d+$/.test(String(payload.parentId)) ? Number(payload.parentId) : 0],
        connection
      );
      if (!parent) throw AppError.validation("Some information is invalid.", { parentId: "That parent location was not found." });
    } else if (payload.level !== "country") {
      throw AppError.validation("Some information is invalid.", { parentId: "A parent is required below country level." });
    }

    const publicId = ulid();
    const slug = slugify(payload.slug || payload.name);
    const result = await execute(
      `INSERT INTO locations
         (public_id, parent_id, level, depth, name, name_ascii, slug, path, path_ids,
          country_id, state_id, city_id, community_id, latitude, longitude,
          status, is_searchable, is_core_market, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?, ?, 1, ?, 'manual', NOW(3))`,
      [
        publicId,
        parent?.id ?? null,
        payload.level,
        parent ? Number(parent.depth) + 1 : 0,
        payload.name,
        payload.name,
        slug,
        parent?.country_id ?? null,
        parent?.state_id ?? (parent?.level === "state" ? parent.id : null),
        parent?.city_id ?? (parent?.level === "city" ? parent.id : null),
        parent?.community_id ?? (parent?.level === "community" ? parent.id : null),
        payload.latitude ?? null,
        payload.longitude ?? null,
        payload.status || "active",
        payload.isCoreMarket ? 1 : 0,
      ],
      connection
    );

    // Fix the ancestor columns for the new row now that its own id exists.
    const own = payload.level === "country" ? "country_id" : payload.level === "state" ? "state_id" : payload.level === "city" ? "city_id" : payload.level === "community" || payload.level === "district" ? "community_id" : null;
    if (own) {
      await execute(`UPDATE locations SET ${own} = ? WHERE id = ?`, [result.insertId, result.insertId], connection);
    }
    return { id: publicId, locationId: String(result.insertId) };
  }).then(async (created) => {
    // The closure table and denormalised paths are rebuilt by the routine that
    // owns them rather than patched by hand.
    await callProcedure("sp_location_rebuild_tree", []);
    return created;
  });
}

export async function updateLocation({ identifier, payload }) {
  const location = await queryOne("SELECT id, public_id FROM locations WHERE public_id = ? AND deleted_at IS NULL", [identifier]);
  if (!location) throw AppError.notFound("That location was not found.");
  const assignments = [];
  const params = [];
  if (payload.name !== undefined) {
    assignments.push("name = ?", "name_ascii = ?");
    params.push(payload.name, payload.name);
  }
  if (payload.slug !== undefined) {
    assignments.push("slug = ?");
    params.push(slugify(payload.slug));
  }
  if (payload.status !== undefined) {
    assignments.push("status = ?");
    params.push(payload.status);
  }
  if (payload.latitude !== undefined) {
    assignments.push("latitude = ?");
    params.push(payload.latitude);
  }
  if (payload.longitude !== undefined) {
    assignments.push("longitude = ?");
    params.push(payload.longitude);
  }
  if (payload.isCoreMarket !== undefined) {
    assignments.push("is_core_market = ?");
    params.push(payload.isCoreMarket ? 1 : 0);
  }
  if (!assignments.length) return { id: location.public_id, updated: false };
  await execute(`UPDATE locations SET ${assignments.join(", ")} WHERE id = ?`, [...params, location.id]);
  return { id: location.public_id, updated: true };
}

export async function archiveLocation({ identifier }) {
  const location = await queryOne("SELECT id, public_id, level FROM locations WHERE public_id = ? AND deleted_at IS NULL", [identifier]);
  if (!location) throw AppError.notFound("That location was not found.");

  // A listing keeps every ancestor's id, not just its own level's — `country_id` and
  // `state_id` were missing here, so archiving a country or state with live listings under
  // it (rather than filed directly at that exact level) passed this check and silently
  // orphaned them: still on the site, pointing at a location that no longer resolves.
  const inUse = await queryValue(
    `SELECT COUNT(*) FROM listings
      WHERE (location_id = ? OR country_id = ? OR state_id = ? OR city_id = ? OR community_id = ? OR sub_community_id = ?)
        AND deleted_at IS NULL`,
    [location.id, location.id, location.id, location.id, location.id, location.id]
  );
  if (Number(inUse) > 0) {
    throw AppError.conflict(`${inUse} listing${Number(inUse) === 1 ? "" : "s"} still reference that location. Move them first.`);
  }

  // Deleting a country or state with cities still under it left those rows pointing at a
  // parent_id that no longer exists — the same silent-orphan failure, one level up. A leaf
  // (sub-community) has nothing under it and always passes this.
  const childCount = await queryValue("SELECT COUNT(*) FROM locations WHERE parent_id = ? AND deleted_at IS NULL", [location.id]);
  if (Number(childCount) > 0) {
    throw AppError.conflict(`${childCount} location${Number(childCount) === 1 ? "" : "s"} still exist under it. Remove those first.`);
  }

  await execute("UPDATE locations SET status = 'inactive', deleted_at = NOW(3) WHERE id = ?", [location.id]);
  return { id: location.public_id, archived: true };
}

export const categorySchema = z.object({
  name: z.string().trim().min(1).max(120),
  namePlural: z.string().trim().max(120).optional(),
  slug: z.string().trim().max(80).optional(),
  description: z.string().trim().max(2000).optional().or(z.literal("")),
  parentCategory: z.string().trim().max(40).optional(),
  status: z.enum(["active", "inactive", "draft"]).optional(),
  sortOrder: z.coerce.number().int().min(0).max(10000).optional(),
  // Real estate types only: which segment the type belongs to (Plot and Whole Building are both).
  propertySegment: z.enum(["residential", "commercial", "both"]).optional(),
});

export async function upsertCategory({ identifier, payload, userId }) {
  return withTransaction(async (connection) => {
    if (identifier) {
      const category = await queryOne(
        `SELECT c.id, c.public_id, c.parent_id, root.code AS root_code FROM categories c
           JOIN categories root ON root.id = c.root_category_id
          WHERE c.public_id = ? AND c.deleted_at IS NULL`,
        [identifier],
        connection
      );
      if (!category) throw AppError.notFound("That category was not found.");
      const assignments = [];
      const params = [];
      if (payload.propertySegment !== undefined && category.root_code === "real-estate" && category.parent_id) {
        assignments.push("property_segment = ?");
        params.push(payload.propertySegment);
      }
      if (payload.name !== undefined) {
        assignments.push("name = ?");
        params.push(payload.name);
      }
      if (payload.namePlural !== undefined) {
        assignments.push("name_plural = ?");
        params.push(payload.namePlural);
      }
      if (payload.slug !== undefined) {
        assignments.push("slug = ?");
        params.push(slugify(payload.slug));
      }
      if (payload.description !== undefined) {
        assignments.push("description = ?");
        params.push(payload.description || null);
      }
      if (payload.status !== undefined) {
        assignments.push("status = ?");
        params.push(payload.status);
      }
      if (payload.sortOrder !== undefined) {
        assignments.push("sort_order = ?");
        params.push(payload.sortOrder);
      }
      if (assignments.length) {
        await execute(`UPDATE categories SET ${assignments.join(", ")} WHERE id = ?`, [...params, category.id], connection);
      }
      return { id: category.public_id, updated: true };
    }

    const parent = resolveCategory(payload.parentCategory);
    if (!parent) throw AppError.validation("Some information is invalid.", { parentCategory: "Choose a marketplace category." });
    // A real-estate type must say whether it is residential, commercial or both, or it would be
    // offered under neither in the listing forms and the website's search.
    const realEstate = parent.listingType === "real-estate";
    if (realEstate && !payload.propertySegment) {
      throw AppError.validation("Some information is invalid.", { propertySegment: "Choose Residential, Commercial or Both." });
    }
    const publicId = ulid();
    const slug = slugify(payload.slug || payload.namePlural || payload.name);
    const parentRow = await queryOne("SELECT id, path FROM categories WHERE id = ?", [parent.rootId], connection);
    const result = await execute(
      `INSERT INTO categories
         (public_id, parent_id, root_category_id, code, slug, name, name_plural, depth, path,
          description, status, is_visible, sort_order, property_segment, detail_table, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 1, ?, ?, ?, NOW(3))`,
      [
        publicId,
        parent.rootId,
        parent.rootId,
        slugify(payload.name),
        slug,
        payload.name,
        payload.namePlural || payload.name,
        `${parentRow?.path || parent.dbCode}/${slug}`,
        payload.description || null,
        payload.status || "active",
        payload.sortOrder ?? 100,
        realEstate ? payload.propertySegment : null,
        realEstate ? "real_estate" : null,
      ],
      connection
    );
    return { id: publicId, categoryId: String(result.insertId), created: true };
  });
}

export const roleSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional().or(z.literal("")),
  databasePermissions: z.array(z.string().max(100)).max(200).optional(),
  /**
   * Which marketplace categories this role covers. An empty array — or the field omitted —
   * means every category, which is the sensible default and keeps every existing role working.
   * Anything listed here narrows the role: see migration 0032 for why the category lives on the
   * grant rather than inside the permission code.
   */
  categoryScope: z.array(z.string().max(60)).max(50).optional(),
  /**
   * Permissions by sidebar menu (menuPermissions.js, 2026-12-05): the keys ticked in the role
   * editor. When sent, they replace the codes and categories above, which the server derives.
   */
  menuPermissions: z.array(z.string().max(160)).max(2000).optional(),
});

export async function upsertRole({ identifier, payload, userId }) {
  return withTransaction(async (connection) => {
    let roleId;
    if (identifier) {
      const role = await queryOne("SELECT id, is_system FROM roles WHERE (id = ? OR code = ?) AND scope = 'platform'", [
        /^\d+$/.test(String(identifier)) ? Number(identifier) : 0,
        String(identifier),
      ], connection);
      if (!role) throw AppError.notFound("That role was not found.");
      roleId = role.id;
      await execute("UPDATE roles SET name = ?, description = ? WHERE id = ?", [payload.name, payload.description || null, roleId], connection);
    } else {
      const code = slugify(payload.name).replace(/-/g, "_").slice(0, 60);
      const existing = await queryValue("SELECT id FROM roles WHERE code = ?", [code], connection);
      if (existing) throw AppError.conflict("A role with that name already exists.");
      const result = await execute(
        `INSERT INTO roles (code, name, description, scope, is_system, sort_order, created_at)
         VALUES (?, ?, ?, 'platform', 0, 100, NOW(3))`,
        [code, payload.name, payload.description || null],
        connection
      );
      roleId = result.insertId;
    }

    if (payload.menuPermissions) {
      const keys = [...new Set(payload.menuPermissions)];
      const unknownKeys = keys.filter((key) => !isMenuPermissionKey(key));
      if (unknownKeys.length) {
        throw AppError.validation("Some permissions are not recognised.", {
          menuPermissions: `Unknown permission ${unknownKeys.slice(0, 5).join(", ")}${unknownKeys.length > 5 ? "…" : ""}.`,
        });
      }
      await execute("DELETE FROM role_menu_permissions WHERE role_id = ?", [roleId], connection);
      for (const key of keys) {
        await execute("INSERT INTO role_menu_permissions (role_id, permission_key, created_at) VALUES (?, ?, NOW(3))", [roleId, key], connection);
      }
      await execute("UPDATE roles SET menu_permissions_at = NOW(3) WHERE id = ?", [roleId], connection);
      // The route codes the keys unlock, so every requirePermission check keeps working. The
      // categories now live on the keys themselves, so the role's category rows go.
      payload = { ...payload, databasePermissions: [...unlockedByMenuKeys(keys).codes], categoryScope: [] };
    }

    if (payload.databasePermissions) {
      const submitted = [...new Set(payload.databasePermissions)];
      // Resolve the whole set in one read, and refuse the request if any code is unknown.
      // The previous behaviour skipped unrecognised codes silently, so a role saved from the
      // matrix could keep almost nothing and report success — the administrator saw a saved
      // role, the user holding it saw an empty portal, and nothing anywhere said why.
      const known = submitted.length
        ? await query(
            `SELECT id, code FROM permissions WHERE code IN (${submitted.map(() => "?").join(", ")})`,
            submitted,
            connection
          )
        : [];
      const knownCodes = new Set(known.map((row) => row.code));
      const unknown = submitted.filter((code) => !knownCodes.has(code));
      if (unknown.length) {
        throw AppError.validation("Some permissions are not recognised.", {
          databasePermissions: `Unknown permission ${unknown.slice(0, 5).join(", ")}${unknown.length > 5 ? "…" : ""}.`,
        });
      }

      await execute("DELETE FROM role_permissions WHERE role_id = ?", [roleId], connection);
      for (const row of known) {
        await execute(
          "INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)",
          [roleId, row.id],
          connection
        );
      }
    }

    if (payload.categoryScope) {
      const categories = [...new Set(payload.categoryScope)];
      const unknownCategory = categories.filter((value) => !resolveCategory(value));
      if (unknownCategory.length) {
        throw AppError.validation("Some categories are not recognised.", {
          categoryScope: `Unknown category ${unknownCategory.join(", ")}.`,
        });
      }
      await execute("DELETE FROM role_scopes WHERE role_id = ? AND scope_type = 'category'", [roleId], connection);
      for (const value of categories) {
        await execute(
          "INSERT IGNORE INTO role_scopes (role_id, scope_type, scope_value, created_at) VALUES (?, 'category', ?, NOW(3))",
          [roleId, resolveCategory(value).listingType],
          connection
        );
      }
    }

    return { id: String(roleId) };
  });
}

export async function deleteRole({ identifier }) {
  const role = await queryOne("SELECT id, is_system FROM roles WHERE (id = ? OR code = ?) AND scope = 'platform'", [
    /^\d+$/.test(String(identifier)) ? Number(identifier) : 0,
    String(identifier),
  ]);
  if (!role) throw AppError.notFound("That role was not found.");
  if (role.is_system) throw AppError.conflict("System roles cannot be deleted.");
  const inUse = await queryValue("SELECT COUNT(*) FROM user_roles WHERE role_id = ?", [role.id]);
  if (Number(inUse) > 0) throw AppError.conflict(`${inUse} users still hold that role.`);
  await execute("DELETE FROM roles WHERE id = ?", [role.id]);
  return { deleted: true };
}

export const internalUserSchema = z.object({
  firstName: z.string().trim().min(1).max(120),
  lastName: z.string().trim().min(1).max(120),
  email: z.string().trim().toLowerCase().email().max(255),
  phone: optionalPhone,
  roleIds: z.array(z.coerce.number().int().positive()).max(10).optional(),
  status: z.enum(INTERNAL_USER_STATUSES).optional(),
  // 0085: who the person is at LivFinder — support agents, moderators and editors are users too.
  jobTitle: z.string().trim().max(120).nullish(),
  department: z.string().trim().max(120).nullish(),
  languageIds: z.array(z.coerce.number().int().positive()).max(20).optional(),
  avatarUrl: z.string().trim().max(500).nullish(),
});

export async function upsertInternalUser({ identifier, payload, userId }) {
  return withTransaction(async (connection) => {
    let targetId;
    if (identifier) {
      const user = await queryOne("SELECT id FROM users WHERE public_id = ? AND deleted_at IS NULL", [identifier], connection);
      if (!user) throw AppError.notFound("That user was not found.");
      targetId = user.id;
      await assertAccessChangeAllowed(
        { targetUserId: targetId, actingUserId: userId, nextStatus: payload.status ?? null, nextRoleIds: payload.roleIds ?? null },
        connection
      );
      const phone = splitPhone(payload.phone);
      await execute(
        `UPDATE users
            SET first_name = ?, last_name = ?, display_name = ?,
                phone_country_code = ?, phone_number = ?, status = COALESCE(?, status),
                job_title = IF(?, ?, job_title), department = IF(?, ?, department),
                avatar_url = IF(?, ?, avatar_url)
          WHERE id = ?`,
        [
          payload.firstName,
          payload.lastName,
          `${payload.firstName} ${payload.lastName}`,
          phone.countryCode,
          phone.number,
          payload.status ?? null,
          payload.jobTitle !== undefined, payload.jobTitle || null,
          payload.department !== undefined, payload.department || null,
          payload.avatarUrl !== undefined, payload.avatarUrl || null,
          targetId,
        ],
        connection
      );
    } else {
      const existing = await queryValue("SELECT id FROM users WHERE email_normalized = ?", [payload.email], connection);
      if (existing) throw AppError.conflict("A user with that email already exists.");
      const { hashPassword } = await import("../auth/passwords.js");
      const { randomToken } = await import("../../utils/ids.js");
      const result = await execute(
        `INSERT INTO users
           (public_id, email, email_normalized, phone_country_code, phone_number, password_hash,
            password_updated_at, status, first_name, last_name, display_name,
            job_title, department, avatar_url, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NOW(3), 'pending_verification', ?, ?, ?, ?, ?, ?, NOW(3))`,
        [
          ulid(),
          payload.email,
          payload.email,
          splitPhone(payload.phone).countryCode,
          splitPhone(payload.phone).number,
          // A random unusable password: the invitee sets their own via reset.
          await hashPassword(randomToken(32)),
          payload.firstName,
          payload.lastName,
          `${payload.firstName} ${payload.lastName}`,
          payload.jobTitle || null,
          payload.department || null,
          payload.avatarUrl || null,
        ],
        connection
      );
      targetId = result.insertId;
    }

    if (payload.roleIds) {
      await execute("DELETE FROM user_roles WHERE user_id = ?", [targetId], connection);
      for (const roleId of payload.roleIds) {
        const role = await queryValue("SELECT id FROM roles WHERE id = ? AND scope = 'platform'", [roleId], connection);
        if (role) {
          await execute(
            "INSERT IGNORE INTO user_roles (user_id, role_id, granted_by_user_id, granted_at) VALUES (?, ?, ?, NOW(3))",
            [targetId, role, userId],
            connection
          );
        }
      }
    }

    if (payload.languageIds) {
      await execute("DELETE FROM user_languages WHERE user_id = ?", [targetId], connection);
      for (const languageId of [...new Set(payload.languageIds)]) {
        await execute(
          "INSERT IGNORE INTO user_languages (user_id, language_id) SELECT ?, id FROM languages WHERE id = ?",
          [targetId, languageId],
          connection
        );
      }
    }

    const publicId = await queryValue("SELECT public_id FROM users WHERE id = ?", [targetId], connection);
    return { id: publicId, userId: String(targetId) };
  });
}

/**
 * Removes a staff user: they can no longer sign in and leave the Users list, while their past
 * actions, chats and audit entries keep their name (soft delete). The same guards as a status
 * change apply — not yourself, not the last active Super Administrator. The email is released
 * so the person can be added again later.
 */
export async function deleteInternalUser({ identifier, actorUserId }) {
  return withTransaction(async (connection) => {
    const user = await queryOne(
      "SELECT id, public_id, email FROM users WHERE public_id = ? AND deleted_at IS NULL LIMIT 1",
      [identifier],
      connection
    );
    if (!user) throw AppError.notFound("That user was not found.");
    if (String(user.id) === String(actorUserId)) {
      throw AppError.forbidden("You cannot delete your own account. Ask another administrator to do it.");
    }
    await assertAccessChangeAllowed({ targetUserId: user.id, actingUserId: actorUserId, nextStatus: "suspended", nextRoleIds: [] }, connection);
    const released = `deleted+${user.id}+${user.email}`.slice(0, 255);
    await execute(
      `UPDATE users
          SET deleted_at = NOW(3), status = 'suspended', session_epoch = session_epoch + 1,
              email = ?, email_normalized = ?
        WHERE id = ?`,
      [released, released.toLowerCase(), user.id],
      connection
    );
    await execute("DELETE FROM user_roles WHERE user_id = ?", [user.id], connection);
    await execute("UPDATE user_sessions SET revoked_at = NOW(3) WHERE user_id = ? AND revoked_at IS NULL", [user.id], connection);
    await execute(
      "UPDATE user_tokens SET consumed_at = NOW(3) WHERE user_id = ? AND consumed_at IS NULL",
      [user.id],
      connection
    ).catch(() => {});
    return { id: user.public_id, email: user.email };
  });
}

/* -------------------------------------------------------------------------- */
/* Organizations, agents and packages                                          */
/* -------------------------------------------------------------------------- */
/**
 * The admin company/individual/agent screens were built against these operations and had
 * nowhere to send them — the Gap Register's "built UI, missing endpoint" row. Each one writes
 * the same tables the portal writes, so a change made by staff and a change made by the owner
 * are indistinguishable afterwards, which is what an audit needs.
 */

export const organizationProfileSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  legalName: z.string().trim().max(200).optional().nullable(),
  tagline: z.string().trim().max(255).optional().nullable(),
  description: z.string().trim().max(5000).optional().nullable(),
  email: z.string().trim().toLowerCase().email().max(255).optional().nullable(),
  phone: optionalPhone,
  whatsapp: optionalPhone,
  websiteUrl: z.string().trim().max(255).optional().nullable(),
  addressLine1: z.string().trim().max(255).optional().nullable(),
  postalCode: z.string().trim().max(30).optional().nullable(),
  countryId: z.coerce.number().int().positive().optional().nullable(),
  stateId: z.coerce.number().int().positive().optional().nullable(),
  cityId: z.coerce.number().int().positive().optional().nullable(),
  communityId: z.coerce.number().int().positive().optional().nullable(),
  foundedYear: z.coerce.number().int().min(1600).max(2200).optional().nullable(),
  employeeCount: z.coerce.number().int().min(0).max(1000000).optional().nullable(),
  seoTitle: z.string().trim().max(255).optional().nullable(),
  seoDescription: z.string().trim().max(500).optional().nullable(),
  isPubliclyVisible: z.boolean().optional(),
  /** An uploaded image's public id (`POST /v1/media/upload`); null removes the logo. */
  logoAssetId: z.string().trim().max(40).optional().nullable(),
});

const ORGANIZATION_COLUMNS = {
  name: "name",
  legalName: "legal_name",
  tagline: "tagline",
  description: "description",
  email: "email",
  phone: "phone",
  whatsapp: "whatsapp",
  websiteUrl: "website_url",
  addressLine1: "address_line1",
  postalCode: "postal_code",
  countryId: "country_id",
  stateId: "state_id",
  cityId: "city_id",
  communityId: "community_id",
  foundedYear: "founded_year",
  employeeCount: "employee_count",
  seoTitle: "seo_title",
  seoDescription: "seo_description",
  isPubliclyVisible: "is_publicly_visible",
};

export async function updateOrganizationProfile({ identifier, payload }) {
  const organization = await queryOne(
    "SELECT id, public_id, name FROM organizations WHERE (public_id = ? OR slug = ?) AND deleted_at IS NULL LIMIT 1",
    [identifier, identifier]
  );
  if (!organization) throw AppError.notFound("That company was not found.");

  const assignments = [];
  const params = [];
  for (const [key, column] of Object.entries(ORGANIZATION_COLUMNS)) {
    if (payload[key] === undefined) continue;
    assignments.push(`${column} = ?`);
    const value = key === "description" ? sanitizeDescription(payload[key]) : payload[key];
    params.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
  }
  // Staff may set any uploaded image as the logo (unlike the portal, which is limited to the
  // account's own uploads): the logo is stored as the asset's URL, as the portal stores it.
  if (payload.logoAssetId !== undefined) {
    let logoUrl = null;
    if (payload.logoAssetId) {
      const asset = await getAssetByPublicId(payload.logoAssetId);
      if (!asset) throw AppError.validation("Some information is invalid.", { logoAssetId: "That image was not found." });
      logoUrl = asset.url;
    }
    assignments.push("logo_url = ?");
    params.push(logoUrl);
  }
  if (!assignments.length) return { id: organization.public_id, updated: false };

  await execute(`UPDATE organizations SET ${assignments.join(", ")}, updated_at = NOW(3) WHERE id = ?`, [
    ...params,
    organization.id,
  ]);
  return { id: organization.public_id, updated: true };
}

/**
 * An individual's profile, written where an individual actually lives.
 *
 * `PATCH /individuals/:id` reused `updateOrganizationProfile`, which looks the identifier up in
 * `organizations`. Individuals are never rows there — they are a `users` row owning an account,
 * with an optional `agents` profile — so every edit came back "That company was not found." This
 * resolves the same row `getAdminIndividual()` reads, writes names, contact details and location
 * to `users`, and profession and bio to the person's agent profile.
 */
export const individualProfileSchema = z.object({
  firstName: z.string().trim().min(1).max(120).optional(),
  lastName: z.string().trim().min(1).max(120).optional(),
  email: z.string().trim().toLowerCase().email().max(255).optional(),
  phone: optionalPhone,
  profession: z.string().trim().max(255).optional().nullable(),
  bio: z.string().trim().max(5000).optional().nullable(),
  countryId: z.coerce.number().int().positive().optional().nullable(),
  cityId: z.coerce.number().int().positive().optional().nullable(),
});

export async function updateIndividualProfile({ identifier, payload }) {
  return withTransaction(async (connection) => {
    const user = await queryOne(
      `SELECT u.id, u.public_id, u.first_name, u.last_name
         FROM users u
         JOIN account_members am ON am.user_id = u.id AND am.role = 'owner' AND am.status = 'active'
         JOIN accounts a ON a.id = am.account_id
         JOIN account_types at ON at.id = a.account_type_id
        WHERE at.requires_organization = 0 AND u.deleted_at IS NULL AND (u.public_id = ? OR u.id = ?)
        LIMIT 1`,
      [identifier, /^\d+$/.test(String(identifier)) ? Number(identifier) : -1],
      connection
    );
    if (!user) throw AppError.notFound("That individual was not found.");

    if (payload.email !== undefined) {
      const taken = await queryValue("SELECT id FROM users WHERE email_normalized = ? AND id <> ?", [payload.email, user.id], connection);
      if (taken) throw AppError.conflict("Another account already uses that email address.");
    }

    const firstName = payload.firstName ?? user.first_name;
    const lastName = payload.lastName ?? user.last_name;
    const userAssignments = [];
    const userParams = [];
    const set = (column, value) => { userAssignments.push(`${column} = ?`); userParams.push(value); };
    if (payload.firstName !== undefined) set("first_name", payload.firstName);
    if (payload.lastName !== undefined) set("last_name", payload.lastName);
    if (payload.firstName !== undefined || payload.lastName !== undefined) set("display_name", `${firstName} ${lastName}`.trim());
    if (payload.email !== undefined) { set("email", payload.email); set("email_normalized", payload.email); }
    if (payload.phone !== undefined) {
      const phone = splitPhone(payload.phone);
      set("phone_country_code", phone.countryCode);
      set("phone_number", phone.number);
    }
    if (payload.countryId !== undefined) set("country_id", payload.countryId);
    if (payload.cityId !== undefined) set("city_id", payload.cityId);
    if (userAssignments.length) {
      await execute(`UPDATE users SET ${userAssignments.join(", ")}, updated_at = NOW(3) WHERE id = ?`, [...userParams, user.id], connection);
    }

    // Profession and bio belong to the agent profile; names follow so the public card agrees.
    const agentAssignments = [];
    const agentParams = [];
    const setAgent = (column, value) => { agentAssignments.push(`${column} = ?`); agentParams.push(value); };
    if (payload.profession !== undefined) setAgent("title", payload.profession);
    if (payload.bio !== undefined) setAgent("bio", sanitizeDescription(payload.bio));
    if (payload.firstName !== undefined || payload.lastName !== undefined) {
      setAgent("first_name", firstName);
      setAgent("last_name", lastName);
      setAgent("display_name", `${firstName} ${lastName}`.trim());
    }
    if (agentAssignments.length) {
      const result = await execute(
        `UPDATE agents SET ${agentAssignments.join(", ")}, updated_at = NOW(3) WHERE user_id = ? AND deleted_at IS NULL`,
        [...agentParams, user.id],
        connection
      );
      // Profession and bio only exist on an agent profile. Without one they would be dropped
      // silently, so say so; creating a profile here would also list the person publicly.
      const wantsProfileText = Boolean(payload.profession) || Boolean(payload.bio);
      if (!result.affectedRows && wantsProfileText) {
        throw AppError.validation("Some information is invalid.", {
          ...(payload.profession ? { profession: "This person has no advisor profile, so a profession cannot be saved." } : {}),
          ...(payload.bio ? { bio: "This person has no advisor profile, so a bio cannot be saved." } : {}),
        });
      }
    }

    return { id: user.public_id, updated: Boolean(userAssignments.length || agentAssignments.length) };
  });
}

export const agentSchema = z.object({
  firstName: z.string().trim().min(1).max(120),
  lastName: z.string().trim().min(1).max(120),
  email: z.string().trim().toLowerCase().email().max(255).optional().nullable(),
  phone: optionalPhone,
  whatsapp: optionalPhone,
  title: z.string().trim().max(120).optional().nullable(),
  bio: z.string().trim().max(4000).optional().nullable(),
  licenseNumber: z.string().trim().max(80).optional().nullable(),
  experienceYears: z.coerce.number().int().min(0).max(80).optional().nullable(),
  organizationId: z.string().trim().max(60).optional().nullable(),
  status: z.enum(["active", "inactive", "suspended"]).optional(),
  isPubliclyVisible: z.boolean().optional(),
});

export async function upsertAgent({ identifier, payload, userId }) {
  return withTransaction(async (connection) => {
    let organizationId = null;
    if (payload.organizationId) {
      const organization = await queryOne(
        "SELECT id FROM organizations WHERE (public_id = ? OR slug = ?) AND deleted_at IS NULL",
        [payload.organizationId, payload.organizationId],
        connection
      );
      if (!organization) throw AppError.validation("Some information is invalid.", { organizationId: "That company was not found." });
      organizationId = organization.id;
    }

    const displayName = `${payload.firstName} ${payload.lastName}`.trim();
    const columns = {
      first_name: payload.firstName,
      last_name: payload.lastName,
      display_name: displayName,
      title: payload.title ?? null,
      bio: sanitizeDescription(payload.bio) ?? null,
      email: payload.email ?? null,
      phone: payload.phone ?? null,
      whatsapp: payload.whatsapp ?? null,
      license_number: payload.licenseNumber ?? null,
      experience_years: payload.experienceYears ?? null,
      ...(payload.status ? { status: payload.status } : {}),
      ...(payload.isPubliclyVisible === undefined ? {} : { is_publicly_visible: payload.isPubliclyVisible ? 1 : 0 }),
      ...(organizationId ? { organization_id: organizationId } : {}),
    };

    if (identifier) {
      const agent = await queryOne(
        "SELECT id, public_id FROM agents WHERE (public_id = ? OR slug = ?) AND deleted_at IS NULL LIMIT 1",
        [identifier, identifier],
        connection
      );
      if (!agent) throw AppError.notFound("That agent was not found.");
      const keys = Object.keys(columns);
      await execute(
        `UPDATE agents SET ${keys.map((key) => `${key} = ?`).join(", ")}, updated_at = NOW(3) WHERE id = ?`,
        [...keys.map((key) => columns[key]), agent.id],
        connection
      );
      return { id: agent.public_id, updated: true };
    }

    // A slug has to be unique and readable; the id keeps it collision-free without a retry loop.
    const publicId = ulid();
    const base = slugify(displayName).slice(0, 120) || "agent";
    const result = await execute(
      `INSERT INTO agents (public_id, organization_id, first_name, last_name, display_name, slug, title, bio,
                           email, phone, whatsapp, license_number, experience_years, status,
                           verification_status, is_publicly_visible, joined_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unverified', ?, NOW(3), NOW(3), NOW(3))`,
      [
        publicId,
        organizationId,
        payload.firstName,
        payload.lastName,
        displayName,
        base,
        payload.title ?? null,
        sanitizeDescription(payload.bio) ?? null,
        payload.email ?? null,
        payload.phone ?? null,
        payload.whatsapp ?? null,
        payload.licenseNumber ?? null,
        payload.experienceYears ?? null,
        payload.status ?? "active",
        payload.isPubliclyVisible === false ? 0 : 1,
      ],
      connection
    );
    await execute("UPDATE agents SET slug = ? WHERE id = ?", [`${base}-${result.insertId}`, result.insertId], connection);
    if (organizationId) {
      await execute(
        `UPDATE organizations SET agent_count = (SELECT COUNT(*) FROM agents a WHERE a.organization_id = ? AND a.deleted_at IS NULL)
          WHERE id = ?`,
        [organizationId, organizationId],
        connection
      );
    }
    return { id: publicId, created: true, actorUserId: userId };
  });
}

/**
 * Create/edit a plan and its per-currency prices.
 *
 * A quota field left blank (`null`) means genuinely unlimited — see migration
 * 0057. `0` is a real, valid cap (Free's "not included at all") and is
 * distinct from that; the two are never coalesced into one another here.
 */
const quotaField = z.union([z.coerce.number().int().min(0).max(1000000), z.null()]).optional();
export const planSchema = z.object({
  name: z.string().trim().min(1).max(120),
  code: z.string().trim().min(1).max(60).optional(),
  description: z.string().trim().max(500).optional().or(z.literal("")),
  tier: z.coerce.number().int().min(0).max(20).optional(),
  billingInterval: z.enum(["monthly", "quarterly", "yearly", "one_time", "custom"]).optional(),
  trialDays: z.coerce.number().int().min(0).max(365).optional(),
  listingQuota: quotaField,
  storageQuota: quotaField,
  featuredQuota: quotaField,
  agentSeatQuota: quotaField,
  leadQuota: quotaField,
  addons: z
    .array(
      z.object({
        code: z.enum(ADDON_CODES),
        isAvailable: z.coerce.boolean().optional(),
        amount: z.coerce.number().min(0).max(100000000).optional(),
      })
    )
    .max(20)
    .optional(),
  isActive: z.coerce.boolean().optional(),
  isPublic: z.coerce.boolean().optional(),
  sortOrder: z.coerce.number().int().min(0).max(10000).optional(),
  prices: z
    .array(
      z.object({
        currency: z.string().trim().length(3),
        amount: z.coerce.number().min(0).max(100000000),
        setupFee: z.coerce.number().min(0).max(100000000).optional(),
      })
    )
    .max(20)
    .optional(),
});

async function upsertPlanPrices(planId, prices, connection) {
  if (!prices) return;
  for (const price of prices) {
    // A blank amount means "leave this currency's price as it is" — the edit
    // form always sends all four currencies, most of them unedited.
    if (price.amount === null || price.amount === undefined) continue;
    const currency = price.currency.toUpperCase();
    const existing = await queryOne(
      "SELECT id FROM plan_prices WHERE plan_id = ? AND currency_code = ? AND country_id IS NULL",
      [planId, currency],
      connection
    );
    if (existing) {
      await execute(
        "UPDATE plan_prices SET amount = ?, setup_fee = ? WHERE id = ?",
        [price.amount, price.setupFee ?? 0, existing.id],
        connection
      );
    } else {
      await execute(
        "INSERT INTO plan_prices (plan_id, currency_code, amount, setup_fee, is_active) VALUES (?, ?, ?, ?, 1)",
        [planId, currency, price.amount, price.setupFee ?? 0],
        connection
      );
    }
  }
}

const PLAN_QUOTA_COLUMNS = ["listing_quota", "storage_quota", "featured_quota"];

export async function upsertPlan({ identifier, payload, userId }) {
  const before = identifier
    ? await queryOne(`SELECT id, ${PLAN_QUOTA_COLUMNS.join(", ")} FROM plans WHERE public_id = ?`, [identifier])
    : null;
  const result = await savePlan({ identifier, payload, userId });
  if (payload.addons && identifier) {
    await syncPlanSubscribers(await queryValue("SELECT id FROM plans WHERE public_id = ?", [identifier]));
  }
  if (before) await syncPlanQuotas(before);
  return result;
}

/**
 * A quota edit reaches the plan's live subscribers. The account's quota mirrors its plan's (it is
 * what listing creation checks), so it was left on the old number and Billing showed "13 / 10"
 * beside "15 listings" (F24). An account whose quota an admin set by hand — anything other than
 * the plan's old value — keeps it.
 */
async function syncPlanQuotas(before) {
  const after = await queryOne(`SELECT ${PLAN_QUOTA_COLUMNS.join(", ")} FROM plans WHERE id = ?`, [before.id]);
  for (const column of PLAN_QUOTA_COLUMNS) {
    if (!after || String(after[column]) === String(before[column])) continue;
    await execute(
      `UPDATE accounts a
          SET a.${column} = ?, a.updated_at = NOW(3)
        WHERE a.${column} <=> ?
          AND EXISTS (SELECT 1 FROM subscriptions s
                       WHERE s.account_id = a.id AND s.plan_id = ? AND s.status IN ('active','trialing','past_due'))`,
      [after[column], before[column], before.id]
    );
    if (column !== "storage_quota") {
      await execute(
        `UPDATE subscriptions SET ${column} = ?, updated_at = NOW(3) WHERE plan_id = ? AND status IN ('active','trialing','past_due')`,
        [after[column] ?? 0, before.id]
      );
    }
  }
}

async function savePlan({ identifier, payload, userId }) {
  return withTransaction(async (connection) => {
    if (identifier) {
      const plan = await queryOne("SELECT id, public_id FROM plans WHERE public_id = ?", [identifier], connection);
      if (!plan) throw AppError.notFound("That plan was not found.");
      const assignments = [];
      const params = [];
      const set = (column, value) => {
        assignments.push(`${column} = ?`);
        params.push(value);
      };
      if (payload.name !== undefined) set("name", payload.name);
      if (payload.description !== undefined) set("description", payload.description || null);
      if (payload.tier !== undefined) set("tier", payload.tier);
      if (payload.billingInterval !== undefined) set("billing_interval", payload.billingInterval);
      if (payload.trialDays !== undefined) set("trial_days", payload.trialDays);
      if (payload.listingQuota !== undefined) set("listing_quota", payload.listingQuota);
      if (payload.storageQuota !== undefined) set("storage_quota", payload.storageQuota);
      if (payload.featuredQuota !== undefined) set("featured_quota", payload.featuredQuota);
      if (payload.agentSeatQuota !== undefined) set("agent_seat_quota", payload.agentSeatQuota);
      if (payload.leadQuota !== undefined) set("lead_quota", payload.leadQuota);
      if (payload.isActive !== undefined) set("is_active", payload.isActive ? 1 : 0);
      if (payload.isPublic !== undefined) set("is_public", payload.isPublic ? 1 : 0);
      if (payload.sortOrder !== undefined) set("sort_order", payload.sortOrder);
      if (assignments.length) {
        await execute(`UPDATE plans SET ${assignments.join(", ")}, updated_at = NOW(3) WHERE id = ?`, [...params, plan.id], connection);
      }
      await upsertPlanPrices(plan.id, payload.prices, connection);
      await upsertPlanAddons(plan.id, payload.addons, connection);
      return { id: plan.public_id, updated: true };
    }

    if (!payload.code) throw AppError.validation("Some information is invalid.", { code: "A plan code is required." });
    const existingCode = await queryOne("SELECT id FROM plans WHERE code = ? OR slug = ?", [payload.code, slugify(payload.code)], connection);
    if (existingCode) throw AppError.validation("Some information is invalid.", { code: "That plan code is already in use." });

    const publicId = ulid();
    const result = await execute(
      `INSERT INTO plans
         (public_id, code, name, slug, description, tier, billing_interval, trial_days,
          listing_quota, storage_quota, featured_quota, agent_seat_quota, lead_quota, is_active, is_public, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))`,
      [
        publicId,
        payload.code,
        payload.name,
        // `slug` is a required, unique column with no default — omitting it
        // failed every create with a raw MySQL error ("doesn't have a default
        // value"). `code` is already checked unique above, and is itself a
        // slug-safe identifier, so deriving from it keeps the two in step.
        slugify(payload.code),
        payload.description || null,
        payload.tier ?? 0,
        payload.billingInterval ?? "monthly",
        payload.trialDays ?? 0,
        payload.listingQuota ?? 0,
        // Blank is unlimited, like the live limit; left out, it follows the owner's 2× example.
        payload.storageQuota !== undefined
          ? payload.storageQuota
          : payload.listingQuota === null
            ? null
            : (payload.listingQuota ?? 0) * 2,
        payload.featuredQuota ?? 0,
        payload.agentSeatQuota ?? 0,
        payload.leadQuota ?? 0,
        payload.isActive === false ? 0 : 1,
        payload.isPublic === false ? 0 : 1,
        payload.sortOrder ?? 100,
      ],
      connection
    );
    await upsertPlanPrices(result.insertId, payload.prices, connection);
    await upsertPlanAddons(result.insertId, payload.addons, connection);
    return { id: publicId, planId: String(result.insertId), created: true };
  });
}

export const packageChangeSchema = z.object({
  // Plans are addressed everywhere else in the admin API by their public_id
  // (that's what `listAdminPackages()` publishes as a plan's `id`, and what the
  // Change Package modal submits back) — this used to coerce that ULID to a
  // number, which is always NaN, so every package change failed validation.
  packageId: z.string().trim().min(1),
  // `next` waits for the renewal date; `now` changes the plan and quotas straight away.
  effective: z.enum(["next", "now"]).default("next"),
  note: z.string().trim().max(500).optional(),
});

/**
 * Moves an account onto a different plan. The actual write (plan lookup,
 * subscription switch, quota mirroring) is shared with the portal's own
 * self-service "Choose Plan" — see `accounts.service.js#assignPlanToAccount`.
 * This wrapper only resolves the admin's account/org identifier.
 */
export async function changeAccountPackage({ identifier, payload, userId }) {
  const account = await accountForAdmin(identifier);
  const result =
    payload.effective === "now"
      ? { ...(await assignPlanToAccount({ accountId: account.id, packageId: payload.packageId })), scheduled: false }
      : await schedulePlanChange({ accountId: account.id, packageId: payload.packageId, userId });
  return { id: account.public_id, ...result };
}

export async function cancelAccountPackageChange({ identifier }) {
  const account = await accountForAdmin(identifier);
  if (!(await cancelScheduledPlanChange(account.id))) throw AppError.notFound("No package change is scheduled.");
  return { id: account.public_id, cancelled: true };
}

async function accountForAdmin(identifier) {
  // A company (account or organization id) or an individual (the owner's user id).
  const account = await queryOne(
    `SELECT a.id, a.public_id FROM accounts a
      LEFT JOIN organizations o ON o.account_id = a.id
      WHERE a.public_id = ? OR o.public_id = ? OR o.slug = ?
         OR a.id = (SELECT am.account_id FROM users u
                      JOIN account_members am ON am.user_id = u.id AND am.role = 'owner' AND am.status = 'active'
                     WHERE u.public_id = ? LIMIT 1)
      LIMIT 1`,
    [identifier, identifier, identifier, identifier]
  );
  if (!account) throw AppError.notFound("That account was not found.");
  return account;
}

export const developmentChangesSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  reason: z.string().trim().max(500).optional(),
  fields: z.record(z.string().max(80), z.string().trim().max(500)).optional(),
});

/** Approve or send back a developer's changes to a published development (0061). */
export async function decideDevelopmentChanges({ identifier, decision, reason, fields, userId }) {
  const project = await queryOne("SELECT id, public_id FROM projects WHERE (public_id = ? OR slug = ?) AND deleted_at IS NULL", [identifier, identifier]);
  if (!project) throw AppError.notFound("That development was not found.");
  const result =
    decision === "approve"
      ? await approveProjectRevision({ projectId: project.id, userId })
      : await rejectProjectRevision({ projectId: project.id, userId, reason, fields });
  return { id: project.public_id, changes: result.status };
}

export const accountAddonSchema = z.object({
  enabled: z.boolean(),
  // Overrides the plan's price for this account; left out, the plan's price applies.
  amount: z.coerce.number().min(0).max(100000000).optional(),
  endsAt: z.string().datetime({ offset: true }).optional().nullable(),
});

/** Free access (0084) for one company or individual, with the package state it leads to. */
export async function getAccountFreeAccess(identifier) {
  const account = await accountForAdmin(identifier);
  const row = await queryOne(
    `SELECT a.free_access, a.free_access_at, u.display_name AS granted_by
       FROM accounts a LEFT JOIN users u ON u.id = a.free_access_by WHERE a.id = ?`,
    [account.id]
  );
  return {
    enabled: Number(row?.free_access) === 1,
    grantedAt: row?.free_access_at ?? null,
    grantedBy: row?.granted_by ?? null,
    package: await accountPackage(account.id),
  };
}

export async function setAccountFreeAccess({ identifier, enabled, userId }) {
  const account = await accountForAdmin(identifier);
  await setFreeAccess(account.id, enabled, userId);
  return getAccountFreeAccess(identifier);
}

export async function listAccountAddonsFor(identifier) {
  const account = await accountForAdmin(identifier);
  return listAccountAddons(account.id);
}

export async function setAccountAddon({ identifier, code, payload, userId }) {
  const account = await accountForAdmin(identifier);
  return payload.enabled
    ? enableAddon({
        accountId: account.id,
        code,
        userId,
        byPlatform: true,
        amount: payload.amount ?? null,
        endsAt: payload.endsAt ? new Date(payload.endsAt) : null,
      })
    : disableAddon({ accountId: account.id, code });
}

/* -------------------------------------------------------------------------- */
/* Real-estate developments                                                    */
/* -------------------------------------------------------------------------- */
/**
 * A development is a `projects` row plus its unit types, payment plans and
 * milestones, amenities, media, floor plans and documents. All of it is written
 * in one transaction: a project that appears without the payment plan an
 * operator entered alongside it is a half-saved record, and no screen would
 * surface the difference.
 *
 * The wizard collected roughly sixty fields and twelve of them were persisted —
 * the tagline, project type, launch status, ownership type, moderation status,
 * highlights, marketing heading, building count, construction start, address,
 * unit types, amenities, every payment plan after the first, every milestone,
 * and all media were dropped on submit. The schema below is the whole form.
 *
 * Status vocabulary is snake_case on the wire, always. The wizard offers
 * "Under Construction" and "on-hold"; `normalizeStatusValue` maps a label or a
 * hyphenated value onto the stored one so an existing form cannot silently
 * write a status the column rejects, and an unknown value is a validation error
 * rather than a default.
 */

/** `Under Construction`, `under-construction` and `under_construction` are one value. */
function normalizeStatusValue(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

const enumIn = (allowed, label) =>
  z
    .string()
    .trim()
    .max(60)
    .transform(normalizeStatusValue)
    .refine((value) => allowed.includes(value), {
      message: `${label} must be one of: ${allowed.join(", ")}.`,
    });

export const DEVELOPMENT_LIFECYCLE = [
  "announced",
  "presale",
  "under_construction",
  "completed",
  "handed_over",
  "on_hold",
  "cancelled",
];
export const DEVELOPMENT_LAUNCH = ["coming_soon", "upcoming", "launched", "sold_out"];
const DEVELOPMENT_MODERATION = ["draft", "pending", "published", "rejected", "archived"];
export const DEVELOPMENT_PROJECT_TYPES = [
  "residential",
  "commercial",
  "mixed_use",
  "hospitality",
  "branded_residence",
  "master_community",
];
export const DEVELOPMENT_OWNERSHIP = ["freehold", "leasehold", "commonhold", "usufruct", "musataha", "other", "unknown"];
/** Property Finder's New Projects types (0083). A Studio is an Apartment with 0 bedrooms. */
export const DEVELOPMENT_UNIT_TYPES = ["apartment", "villa", "townhouse", "penthouse", "duplex"];
const LEGACY_DEVELOPMENT_UNIT_TYPES = { studio: "apartment", loft: "apartment", studios: "apartment", apartments: "apartment" };
export const DEVELOPMENT_AVAILABILITY = ["available", "limited", "sold_out", "coming_soon"];
export const PAYMENT_PLAN_TYPES = ["construction_linked", "time_linked", "post_handover", "cash", "custom"];
export const MILESTONE_TRIGGERS = [
  "booking",
  "contract",
  "construction_percent",
  "months_from_booking",
  "months_from_handover",
  "handover",
  "date",
];
const DOCUMENT_TYPES = [
  "brochure",
  "floor_plan",
  "price_list",
  "payment_plan",
  "title_deed",
  "survey",
  "inspection_report",
  "service_charge",
  "spec_sheet",
  "maintenance_log",
  "registration",
  "insurance",
  "contract",
  "noc",
  "valuation",
  "other",
];
const DOCUMENT_VISIBILITY = ["public", "gated", "restricted", "internal"];

const nullableDate = z.string().trim().max(20).optional().nullable();

const unitTypeSchema = z.object({
  unitType: z.preprocess(
    (value) => (typeof value === "string" ? LEGACY_DEVELOPMENT_UNIT_TYPES[value.trim().toLowerCase()] || value : value),
    enumIn(DEVELOPMENT_UNIT_TYPES, "Unit type")
  ),
  name: z.string().trim().max(160).optional().nullable(),
  bedrooms: z.coerce.number().int().min(0).max(60).optional().nullable(),
  bathrooms: z.coerce.number().min(0).max(60).optional().nullable(),
  minSize: z.coerce.number().min(0).max(1e9).optional().nullable(),
  maxSize: z.coerce.number().min(0).max(1e9).optional().nullable(),
  areaUnit: z.string().trim().max(20).optional().nullable(),
  startingPrice: z.coerce.number().min(0).max(1e15).optional().nullable(),
  maxPrice: z.coerce.number().min(0).max(1e15).optional().nullable(),
  currencyCode: z.string().trim().length(3).optional().nullable(),
  availability: enumIn(DEVELOPMENT_AVAILABILITY, "Availability").optional(),
  availableUnits: z.coerce.number().int().min(0).max(100000).optional().nullable(),
  totalUnits: z.coerce.number().int().min(0).max(100000).optional().nullable(),
  sortOrder: z.coerce.number().int().min(0).max(1000).optional(),
});

const milestoneSchema = z.object({
  name: z.string().trim().min(1).max(200),
  triggerType: enumIn(MILESTONE_TRIGGERS, "Milestone trigger").optional(),
  constructionPercent: z.coerce.number().min(0).max(100).optional().nullable(),
  monthsOffset: z.coerce.number().int().min(0).max(600).optional().nullable(),
  date: nullableDate,
  percentage: z.coerce.number().min(0).max(100).optional().nullable(),
  amount: z.coerce.number().min(0).max(1e15).optional().nullable(),
  currencyCode: z.string().trim().length(3).optional().nullable(),
  notes: z.string().trim().max(300).optional().nullable(),
});

const paymentPlanSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(1000).optional().nullable(),
  planType: enumIn(PAYMENT_PLAN_TYPES, "Payment plan type").optional(),
  downPaymentPercent: z.coerce.number().min(0).max(100).optional().nullable(),
  duringConstructionPercent: z.coerce.number().min(0).max(100).optional().nullable(),
  onHandoverPercent: z.coerce.number().min(0).max(100).optional().nullable(),
  postHandoverPercent: z.coerce.number().min(0).max(100).optional().nullable(),
  postHandoverMonths: z.coerce.number().int().min(0).max(600).optional().nullable(),
  waivesRegistrationFee: z.boolean().optional(),
  serviceChargeWaiverYears: z.coerce.number().int().min(0).max(30).optional().nullable(),
  guaranteedReturnPercent: z.coerce.number().min(0).max(100).optional().nullable(),
  guaranteedReturnYears: z.coerce.number().int().min(0).max(30).optional().nullable(),
  milestones: z.array(milestoneSchema).max(40).optional(),
});

export const mediaRefSchema = z.object({
  mediaAssetId: z.string().trim().min(1).max(64),
  caption: z.string().trim().max(500).optional().nullable(),
  isPrimary: z.boolean().optional(),
  sortOrder: z.coerce.number().int().min(0).max(1000).optional(),
});

const floorPlanSchema = z.object({
  name: z.string().trim().min(1).max(160),
  unitType: z.string().trim().max(80).optional().nullable(),
  bedrooms: z.coerce.number().int().min(0).max(50).optional().nullable(),
  mediaAssetId: z.string().trim().max(64).optional().nullable(),
  floorLevel: z.coerce.number().int().min(-20).max(300).optional().nullable(),
  areaSqm: z.coerce.number().min(0).max(1e7).optional().nullable(),
  areaSqft: z.coerce.number().min(0).max(1e7).optional().nullable(),
  requiresLead: z.boolean().optional(),
  isPublic: z.boolean().optional(),
  sortOrder: z.coerce.number().int().min(0).max(1000).optional(),
});

const documentSchema = z.object({
  title: z.string().trim().min(1).max(255),
  documentType: enumIn(DOCUMENT_TYPES, "Document type").optional(),
  description: z.string().trim().max(1000).optional().nullable(),
  visibility: enumIn(DOCUMENT_VISIBILITY, "Document visibility").optional(),
  mediaAssetId: z.string().trim().max(64).optional().nullable(),
  version: z.string().trim().max(40).optional().nullable(),
});

export const developmentSchema = z.object({
  name: z.string().trim().min(1).max(200),
  tagline: z.string().trim().max(255).optional().nullable(),
  description: z.string().trim().max(8000).optional().nullable(),
  marketingHeading: z.string().trim().max(255).optional().nullable(),
  highlights: z.array(z.string().trim().max(300)).max(30).optional(),
  developerId: z.string().trim().max(60).optional().nullable(),
  categoryId: z.coerce.number().int().positive().optional().nullable(),
  projectType: enumIn(DEVELOPMENT_PROJECT_TYPES, "Project type").optional(),
  ownershipType: enumIn(DEVELOPMENT_OWNERSHIP, "Ownership type").optional(),

  // Three separate concepts, never collapsed into one field.
  status: enumIn(DEVELOPMENT_LIFECYCLE, "Development status").optional(),
  launchStatus: enumIn(DEVELOPMENT_LAUNCH, "Launch status").optional(),
  moderationStatus: enumIn(DEVELOPMENT_MODERATION, "Moderation status").optional(),
  // Set alongside `moderationStatus: "rejected"`; cleared automatically in
  // `upsertDevelopment` once the moderation status moves away from "rejected".
  rejectionReason: z.string().trim().max(500).optional().nullable(),

  launchDate: nullableDate,
  constructionStartDate: nullableDate,
  handoverDate: nullableDate,
  completionPercentage: z.coerce.number().min(0).max(100).optional().nullable(),
  totalUnits: z.coerce.number().int().min(0).max(100000).optional().nullable(),
  availableUnits: z.coerce.number().int().min(0).max(100000).optional().nullable(),
  buildingCount: z.coerce.number().int().min(0).max(1000).optional().nullable(),
  minPrice: z.coerce.number().min(0).optional().nullable(),
  maxPrice: z.coerce.number().min(0).optional().nullable(),
  currencyCode: z.string().trim().length(3).optional().nullable(),

  countryId: z.coerce.number().int().positive().optional().nullable(),
  stateId: z.coerce.number().int().positive().optional().nullable(),
  cityId: z.coerce.number().int().positive().optional().nullable(),
  communityId: z.coerce.number().int().positive().optional().nullable(),
  subCommunityId: z.coerce.number().int().positive().optional().nullable(),
  address: z.string().trim().max(255).optional().nullable(),
  latitude: z.coerce.number().min(-90).max(90).optional().nullable(),
  longitude: z.coerce.number().min(-180).max(180).optional().nullable(),

  coverImageUrl: z.string().trim().max(500).optional().nullable(),
  brochureUrl: z.string().trim().max(500).optional().nullable(),
  // A hosted video URL (YouTube / Vimeo / a direct link). An uploaded video goes
  // through the `video` media role instead; the two are mutually exclusive and
  // the detail tab clears one when it sets the other. Empty string clears it.
  videoUrl: z
    .string()
    .trim()
    .max(500)
    .optional()
    .nullable()
    .transform((value) => (value === undefined ? undefined : value || null)),
  amenities: z.array(z.string().trim().max(160)).max(120).optional(),
  unitTypes: z.array(unitTypeSchema).max(60).optional(),
  paymentPlans: z.array(paymentPlanSchema).max(12).optional(),
  gallery: z.array(mediaRefSchema).max(80).optional(),
  masterplan: z.array(mediaRefSchema).max(6).optional(),
  video: z.array(mediaRefSchema).max(4).optional(),
  brochure: z.array(mediaRefSchema).max(4).optional(),
  floorPlans: z.array(floorPlanSchema).max(60).optional(),
  documents: z.array(documentSchema).max(40).optional(),

  isFeatured: z.boolean().optional(),
  acceptsInquiries: z.boolean().optional(),
  isPubliclyVisible: z.boolean().optional(),
  seoTitle: z.string().trim().max(255).optional().nullable(),
  seoDescription: z.string().trim().max(500).optional().nullable(),

  /**
   * Retained so an existing caller sending a single plan still works. It is
   * folded into `paymentPlans` before anything is written, so there is one code
   * path and one validation rule.
   */
  paymentPlan: paymentPlanSchema.optional().nullable(),
});

const DEVELOPMENT_COLUMNS = {
  name: "name",
  tagline: "tagline",
  description: "description",
  marketingHeading: "marketing_heading",
  projectType: "project_type",
  ownershipType: "ownership_type",
  status: "status",
  launchStatus: "launch_status",
  moderationStatus: "moderation_status",
  rejectionReason: "rejection_reason",
  launchDate: "launch_date",
  constructionStartDate: "construction_start_date",
  handoverDate: "handover_date",
  completionPercentage: "completion_percentage",
  totalUnits: "total_units",
  availableUnits: "available_units",
  buildingCount: "building_count",
  minPrice: "min_price",
  maxPrice: "max_price",
  currencyCode: "currency_code",
  countryId: "country_id",
  stateId: "state_id",
  cityId: "city_id",
  communityId: "community_id",
  subCommunityId: "sub_community_id",
  address: "address_line1",
  latitude: "latitude",
  longitude: "longitude",
  coverImageUrl: "cover_image_url",
  brochureUrl: "brochure_url",
  videoUrl: "video_url",
  isFeatured: "is_featured",
  acceptsInquiries: "accepts_inquiries",
  isPubliclyVisible: "is_publicly_visible",
  seoTitle: "seo_title",
  seoDescription: "seo_description",
  categoryId: "category_id",
};

/**
 * A plan's instalments have to describe the whole price.
 *
 * Checked against the milestones when there are any and against the four
 * headline percentages otherwise, because those are two spellings of the same
 * schedule and an operator fills in one or the other. A plan summing to 90%
 * under-bills every buyer on it and nothing downstream would catch it.
 */
function validatePaymentPlan(plan, index) {
  const field = (key) => `paymentPlans.${index}.${key}`;
  const milestones = plan.milestones || [];
  const percentageMilestones = milestones.filter(
    (milestone) => milestone.percentage !== null && milestone.percentage !== undefined
  );
  if (percentageMilestones.length) {
    // Mixed schedules are legitimate — a fixed instalment alongside percentages —
    // but then the percentages alone cannot be expected to reach 100.
    const hasFixedAmounts = milestones.some(
      (milestone) => milestone.amount !== null && milestone.amount !== undefined
    );
    const total = percentageMilestones.reduce((sum, milestone) => sum + Number(milestone.percentage), 0);
    if (!hasFixedAmounts && Math.abs(total - 100) > 0.01) {
      throw AppError.validation("A payment plan's milestones must add up to 100%.", {
        [field("milestones")]: `The milestones on "${plan.name}" currently total ${Number(total.toFixed(2))}%.`,
      });
    }
    return;
  }
  const headline =
    Number(plan.downPaymentPercent ?? 0) +
    Number(plan.duringConstructionPercent ?? 0) +
    Number(plan.onHandoverPercent ?? 0) +
    Number(plan.postHandoverPercent ?? 0);
  if (headline === 0) return; // A plan with no percentages at all is a cash plan.
  if (Math.abs(headline - 100) > 0.01) {
    throw AppError.validation("The payment plan must add up to 100%.", {
      [field("downPaymentPercent")]: `The instalments on "${plan.name}" currently total ${Number(headline.toFixed(2))}%.`,
    });
  }
}

async function writePaymentPlans({ projectId, plans, developerBrandId }, connection) {
  if (plans === undefined) return;
  plans.forEach(validatePaymentPlan);

  // Replaced wholesale: the form edits the full set, and a diff would leave a
  // plan an operator deleted still attached. ON DELETE CASCADE takes the
  // milestones with them.
  await execute("DELETE FROM project_payment_plans WHERE project_id = ?", [projectId], connection);

  for (const plan of plans) {
    const result = await execute(
      `INSERT INTO project_payment_plans
         (project_id, developer_brand_id, name, description, plan_type,
          down_payment_percent, during_construction_percent, on_handover_percent,
          post_handover_percent, post_handover_months, waives_registration_fee,
          service_charge_waiver_years, guaranteed_return_percent, guaranteed_return_years,
          is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(3), NOW(3))`,
      [
        projectId,
        developerBrandId,
        plan.name,
        plan.description ?? null,
        plan.planType ?? "construction_linked",
        plan.downPaymentPercent ?? null,
        plan.duringConstructionPercent ?? null,
        plan.onHandoverPercent ?? null,
        plan.postHandoverPercent ?? null,
        plan.postHandoverMonths ?? null,
        plan.waivesRegistrationFee ? 1 : 0,
        plan.serviceChargeWaiverYears ?? null,
        plan.guaranteedReturnPercent ?? null,
        plan.guaranteedReturnYears ?? null,
      ],
      connection
    );
    const planId = result.insertId;
    for (const [index, milestone] of (plan.milestones || []).entries()) {
      await execute(
        `INSERT INTO payment_plan_milestones
           (plan_id, sequence_number, name, trigger_type, construction_percent, months_offset,
            fixed_date, amount_percent, fixed_amount, currency_code, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          planId,
          index + 1,
          milestone.name,
          milestone.triggerType ?? "months_from_booking",
          milestone.constructionPercent ?? null,
          milestone.monthsOffset ?? null,
          milestone.date || null,
          milestone.percentage ?? null,
          milestone.amount ?? null,
          milestone.currencyCode ?? null,
          milestone.notes ?? null,
        ],
        connection
      );
    }
  }
}

/**
 * A development's amenities: Property Finder's list, the one linked to Real Estate Developments
 * (0083). Each is matched to that list (PF codes and earlier names included) and saved under
 * its list name; anything not on the list is left off.
 */
async function writeAmenities({ projectId, amenities }, connection) {
  if (amenities === undefined) return;
  await execute("DELETE FROM project_amenities WHERE project_id = ?", [projectId], connection);
  const seen = new Set();
  const saved = [];
  for (const label of amenities) {
    const lookup = amenityLookupSlug(label, slugify);
    if (!lookup) continue;
    const feature = await queryOne(
      `SELECT f.slug, f.name, f.sort_order FROM features f
         JOIN category_features cf ON cf.feature_id = f.id
         JOIN categories c ON c.id = cf.category_id AND c.code = 'real-estate-developments'
        WHERE f.slug = ? OR f.code = ? OR LOWER(f.name) = LOWER(?) LIMIT 1`,
      [lookup, lookup, String(label).trim()],
      connection
    );
    if (!feature || seen.has(feature.slug)) continue;
    seen.add(feature.slug);
    saved.push(feature);
  }
  saved.sort((a, b) => Number(a.sort_order) - Number(b.sort_order));
  for (const [index, feature] of saved.entries()) {
    await execute(
      "INSERT INTO project_amenities (project_id, slug, label, sort_order, created_at) VALUES (?, ?, ?, ?, NOW(3))",
      [projectId, feature.slug, feature.name, index],
      connection
    );
  }
  // The legacy JSON column is kept in step so nothing reading it goes stale.
  await execute("UPDATE projects SET amenities = ? WHERE id = ?", [JSON.stringify(saved.map((feature) => feature.name)), projectId], connection);
}

async function writeUnitTypes({ projectId, unitTypes }, connection) {
  if (unitTypes === undefined) return;
  await execute("DELETE FROM project_unit_types WHERE project_id = ?", [projectId], connection);
  for (const [index, unit] of unitTypes.entries()) {
    const areaUnitId = unit.areaUnit
      ? await queryValue("SELECT id FROM measurement_units WHERE code = ? LIMIT 1", [unit.areaUnit], connection)
      : null;
    await execute(
      `INSERT INTO project_unit_types
         (public_id, project_id, unit_type, name, bedrooms, bathrooms, min_size, max_size, area_unit_id,
          starting_price, max_price, currency_code, availability, available_units, total_units, sort_order,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))`,
      [
        ulid(),
        projectId,
        unit.unitType,
        unit.name ?? null,
        unit.bedrooms ?? null,
        unit.bathrooms ?? null,
        unit.minSize ?? null,
        unit.maxSize ?? null,
        areaUnitId ?? null,
        unit.startingPrice ?? null,
        unit.maxPrice ?? null,
        unit.currencyCode ?? null,
        unit.availability ?? "available",
        unit.availableUnits ?? null,
        unit.totalUnits ?? null,
        unit.sortOrder ?? index,
      ],
      connection
    );
  }
}

/** Resolves a media asset's public id to its row, refusing an unknown one. */
async function resolveMediaAsset(publicId, connection) {
  if (!publicId) return null;
  const asset = await queryOne(
    "SELECT id, COALESCE(cdn_url, url) AS url FROM media_assets WHERE public_id = ? AND deleted_at IS NULL LIMIT 1",
    [publicId],
    connection
  );
  if (!asset) {
    throw AppError.validation("Some information is invalid.", {
      mediaAssetId: "That file was not found in the media library.",
    });
  }
  return asset;
}

/**
 * Media, as attachments rather than as file objects held in browser state.
 *
 * The wizard kept uploads in a React state array and posted none of them, so a
 * gallery survived exactly as long as the tab did. Assets are uploaded through
 * the media library first and referenced here by public id.
 */
async function writeMedia({ projectId, payload }, connection) {
  const roles = { gallery: payload.gallery, masterplan: payload.masterplan, video: payload.video, brochure: payload.brochure };
  for (const [role, entries] of Object.entries(roles)) {
    if (entries === undefined) continue;
    await execute(
      "DELETE FROM media_attachments WHERE attachable_type = 'project' AND attachable_id = ? AND role = ?",
      [projectId, role],
      connection
    );
    for (const [index, entry] of entries.entries()) {
      const asset = await resolveMediaAsset(entry.mediaAssetId, connection);
      await execute(
        `INSERT INTO media_attachments
           (media_asset_id, attachable_type, attachable_id, role, sort_order, is_primary, caption, created_at)
         VALUES (?, 'project', ?, ?, ?, ?, ?, NOW(3))
         ON DUPLICATE KEY UPDATE sort_order = VALUES(sort_order), is_primary = VALUES(is_primary), caption = VALUES(caption)`,
        [asset.id, projectId, role, entry.sortOrder ?? index, entry.isPrimary ? 1 : 0, entry.caption ?? null],
        connection
      );
    }
    // The card reads `cover_image_url`; keeping it in step with the primary
    // gallery image is what stops a project publishing with a blank tile.
    if (role === "gallery") {
      const primary = entries.find((entry) => entry.isPrimary) || entries[0];
      const asset = primary ? await resolveMediaAsset(primary.mediaAssetId, connection) : null;
      await execute("UPDATE projects SET cover_image_url = ? WHERE id = ?", [asset?.url ?? null, projectId], connection);
    }
  }

  if (payload.floorPlans !== undefined) {
    await execute("DELETE FROM floor_plans WHERE project_id = ?", [projectId], connection);
    for (const [index, plan] of payload.floorPlans.entries()) {
      const asset = plan.mediaAssetId ? await resolveMediaAsset(plan.mediaAssetId, connection) : null;
      await execute(
        `INSERT INTO floor_plans
           (project_id, name, unit_type, bedrooms, floor_level, media_asset_id, total_area_sqm,
            total_area_sqft, is_public, requires_lead, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))`,
        [
          projectId,
          plan.name,
          plan.unitType ?? null,
          plan.bedrooms ?? null,
          plan.floorLevel ?? null,
          asset?.id ?? null,
          plan.areaSqm ?? null,
          plan.areaSqft ?? null,
          plan.isPublic === false ? 0 : 1,
          plan.requiresLead ? 1 : 0,
          plan.sortOrder ?? index,
        ],
        connection
      );
    }
  }

  if (payload.documents !== undefined) {
    // Soft-deleted rather than removed: a document may already have access
    // grants and download history attached to it.
    await execute(
      "UPDATE documents SET deleted_at = NOW(3) WHERE owner_type = 'project' AND owner_id = ? AND deleted_at IS NULL",
      [projectId],
      connection
    );
    for (const document of payload.documents) {
      const asset = document.mediaAssetId ? await resolveMediaAsset(document.mediaAssetId, connection) : null;
      await execute(
        `INSERT INTO documents
           (public_id, media_asset_id, owner_type, owner_id, document_type, title, description,
            visibility, version, status, created_at, updated_at)
         VALUES (?, ?, 'project', ?, ?, ?, ?, ?, ?, 'active', NOW(3), NOW(3))`,
        [
          ulid(),
          asset?.id ?? null,
          projectId,
          document.documentType ?? "other",
          document.title,
          document.description ?? null,
          document.visibility ?? "gated",
          document.version ?? null,
        ],
        connection
      );
    }
  }
}

/**
 * `published_at` is set the first time a project becomes published and is never
 * moved by a later edit — it is the publication date, not the last-saved date,
 * and the sitemap and the "recently launched" rail both read it.
 */
function publicationAssignments(payload, current) {
  const assignments = [];
  const params = [];
  const nextModeration = payload.moderationStatus ?? current?.moderation_status;
  const becomingPublished =
    nextModeration === "published" && payload.isPubliclyVisible !== false && !current?.published_at;
  if (becomingPublished) {
    assignments.push("published_at = NOW(3)");
  }
  // Publication is one decision expressed in two columns; keeping them in step
  // here means no screen has to reason about a published-but-invisible project.
  if (payload.moderationStatus !== undefined && payload.isPubliclyVisible === undefined) {
    assignments.push("is_publicly_visible = ?");
    params.push(nextModeration === "published" ? 1 : 0);
  }
  // A rejection reason belongs to one rejection. Once the moderation status
  // moves off "rejected" — republished, restored to draft, whatever comes next
  // — the old reason would otherwise linger and read as live. `DEVELOPMENT_COLUMNS`
  // already writes an explicitly-sent `rejectionReason` (the Reject action always
  // sends one); this only clears it when the caller did not.
  if (
    payload.moderationStatus !== undefined &&
    nextModeration !== "rejected" &&
    payload.rejectionReason === undefined &&
    current?.rejection_reason
  ) {
    assignments.push("rejection_reason = NULL");
  }
  return { assignments, params };
}

/**
 * Fill in the ancestors of whatever location the operator actually picked.
 *
 * The form asks for a community; the canonical path needs country, state, city
 * and community, and a filter needs every tier the project sits under. Deriving
 * them from `locations`' own denormalised ancestry means an operator cannot
 * produce a project filed under a city in the wrong state, and cannot end up
 * with a truncated public URL because a tier they never saw was left null.
 *
 * Explicit values win: an operator who did set a tier is not overruled.
 */
async function resolveLocationAncestry(payload, connection) {
  const deepest =
    payload.subCommunityId ?? payload.communityId ?? payload.cityId ?? payload.stateId ?? payload.countryId ?? null;
  if (!deepest) return {};
  const row = await queryOne(
    "SELECT id, level, country_id, state_id, city_id, community_id FROM locations WHERE id = ? AND deleted_at IS NULL LIMIT 1",
    [deepest],
    connection
  );
  if (!row) {
    throw AppError.validation("Some information is invalid.", { communityId: "That location was not found." });
  }
  const own = {
    country: row.level === "country" ? row.id : row.country_id,
    state: row.level === "state" ? row.id : row.state_id,
    city: row.level === "city" ? row.id : row.city_id,
    community: ["community", "district"].includes(row.level) ? row.id : row.community_id,
    subCommunity: ["sub_community", "building"].includes(row.level) ? row.id : null,
  };
  return {
    countryId: payload.countryId ?? own.country ?? null,
    stateId: payload.stateId ?? own.state ?? null,
    cityId: payload.cityId ?? own.city ?? null,
    communityId: payload.communityId ?? own.community ?? null,
    subCommunityId: payload.subCommunityId ?? own.subCommunity ?? null,
  };
}

export async function upsertDevelopment({ identifier, payload, userId }) {
  // A single `paymentPlan` from an older caller becomes the one-element set, so
  // there is one write path and one validation rule.
  const plans = payload.paymentPlans ?? (payload.paymentPlan ? [payload.paymentPlan] : undefined);
  // The status before this save, so the developer is emailed only when a decision changes it.
  const before = identifier && payload.moderationStatus !== undefined
    ? await queryOne("SELECT moderation_status FROM projects WHERE public_id = ? OR slug = ? LIMIT 1", [identifier, identifier])
    : null;

  const projectId = await withTransaction(async (connection) => {
    let developerBrandId = null;
    if (payload.developerId) {
      const brand = await queryOne(
        "SELECT id FROM brands WHERE (public_id = ? OR slug = ?) AND deleted_at IS NULL LIMIT 1",
        [payload.developerId, payload.developerId],
        connection
      );
      if (!brand) throw AppError.validation("Some information is invalid.", { developerId: "That developer was not found." });
      developerBrandId = brand.id;
    }

    const located = { ...payload, ...(await resolveLocationAncestry(payload, connection)) };

    const assignments = [];
    const params = [];
    for (const [key, column] of Object.entries(DEVELOPMENT_COLUMNS)) {
      if (located[key] === undefined) continue;
      assignments.push(`${column} = ?`);
      params.push(typeof located[key] === "boolean" ? (located[key] ? 1 : 0) : located[key]);
    }
    if (payload.highlights !== undefined) {
      assignments.push("highlights = ?");
      params.push(JSON.stringify(payload.highlights));
    }
    if (developerBrandId) {
      assignments.push("developer_brand_id = ?");
      params.push(developerBrandId);
    }

    let project;
    if (identifier) {
      project = await queryOne(
        "SELECT id, public_id, slug, moderation_status, published_at, rejection_reason FROM projects WHERE (public_id = ? OR slug = ?) AND deleted_at IS NULL LIMIT 1",
        [identifier, identifier],
        connection
      );
      if (!project) throw AppError.notFound("That development was not found.");
    } else {
      const publicId = ulid();
      const base = slugify(payload.name).slice(0, 180) || "development";
      // Every project hangs off the Real Estate root; the caller may narrow it
      // to a sub-category but has no natural place on the form to be asked.
      const categoryId =
        payload.categoryId ??
        (await queryValue("SELECT id FROM categories WHERE code = 'real-estate' AND depth = 0 LIMIT 1", [], connection));
      const result = await execute(
        `INSERT INTO projects (public_id, name, slug, category_id, status, moderation_status,
                               is_publicly_visible, listing_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'draft', 0, 0, NOW(3), NOW(3))`,
        [publicId, payload.name, base, categoryId, payload.status ?? "announced"],
        connection
      );
      await execute("UPDATE projects SET slug = ? WHERE id = ?", [`${base}-${result.insertId}`, result.insertId], connection);
      project = { id: result.insertId, public_id: publicId, slug: `${base}-${result.insertId}`, moderation_status: "draft", published_at: null };
    }

    const publication = publicationAssignments(payload, project);
    const allAssignments = [...assignments, ...publication.assignments];
    if (allAssignments.length) {
      await execute(
        `UPDATE projects SET ${allAssignments.join(", ")}, updated_at = NOW(3) WHERE id = ?`,
        [...params, ...publication.params, project.id],
        connection
      );
    }

    await writePaymentPlans({ projectId: project.id, plans, developerBrandId }, connection);
    await writeAmenities({ projectId: project.id, amenities: payload.amenities }, connection);
    await writeUnitTypes({ projectId: project.id, unitTypes: payload.unitTypes }, connection);
    await writeMedia({ projectId: project.id, payload }, connection);

    /**
     * The canonical path is rebuilt inside the same transaction, every time.
     *
     * A slug or location edit that left a stale path would either 404 the
     * project or leave two URLs claiming it. `sp_rebuild_project_canonical_path`
     * is the only writer of that column, so this is the one call site.
     */
    // An admin's decision on the whole development (unpublish, reject, back to draft) closes any
    // open revision of the developer's changes (0061).
    if (payload.moderationStatus !== undefined && payload.moderationStatus !== "published") {
      await closeOpenProjectRevision(project.id, connection);
    }
    // While a developer's changes wait for approval the URL stays put; approving rebuilds it.
    const pending = await queryValue("SELECT pending_revision_id FROM projects WHERE id = ?", [project.id], connection);
    if (!pending) await callProcedure("sp_rebuild_project_canonical_path", [project.id], connection);
    return { id: project.id, publicId: project.public_id, created: !identifier };
  });

  /**
   * The public projection is refreshed after the transaction commits.
   *
   * It reads the committed row — including the visibility rules that decide
   * whether the project belongs in it at all — so refreshing inside the
   * transaction would project uncommitted state, and an unpublish would leave
   * the row searchable until the next write.
   */
  await callProcedure("sp_refresh_project_search", [projectId.id]);

  const DECISION_FOR = { published: "approve", rejected: "reject", archived: "archive", draft: "unpublish" };
  if (before && payload.moderationStatus !== before.moderation_status && DECISION_FOR[payload.moderationStatus]) {
    // Back to draft only counts as a decision when the development had been live.
    if (payload.moderationStatus !== "draft" || before.moderation_status === "published") {
      const { emailDevelopmentDecision } = await import("../email/events.js");
      await emailDevelopmentDecision({ projectId: projectId.id, decision: DECISION_FOR[payload.moderationStatus], reason: payload.rejectionReason ?? null });
    }
  }

  return projectId.created
    ? { id: projectId.publicId, created: true, actorUserId: userId }
    : { id: projectId.publicId, updated: true };
}

export async function archiveDevelopment({ identifier }) {
  const project = await queryOne(
    "SELECT id, public_id, listing_count FROM projects WHERE (public_id = ? OR slug = ?) AND deleted_at IS NULL LIMIT 1",
    [identifier, identifier]
  );
  if (!project) throw AppError.notFound("That development was not found.");
  // Listings point at the project; removing it under them would orphan live inventory.
  const live = await queryValue(
    "SELECT COUNT(*) FROM listings WHERE project_id = ? AND deleted_at IS NULL AND status = 'active'",
    [project.id]
  );
  if (Number(live) > 0) {
    throw AppError.conflict(`${live} active listings still belong to this development.`);
  }
  await execute(
    "UPDATE projects SET deleted_at = NOW(3), is_publicly_visible = 0, moderation_status = 'archived' WHERE id = ?",
    [project.id]
  );
  await closeOpenProjectRevision(project.id);
  // Out of the projection immediately: an archived project has no public page,
  // and leaving the row would keep it in results and in the sitemap.
  await callProcedure("sp_refresh_project_search", [project.id]);
  return { id: project.public_id, archived: true };
}

/* -------------------------------------------------------------------------- */
/* Brands and models                                                           */
/* -------------------------------------------------------------------------- */
/**
 * Inventory breadth was capped by a SQL file.
 *
 * Listing creation verifies the brand and model against the catalogue and refuses anything not
 * in it ("That make is not in the catalogue."). The catalogue was seeded once by
 * `031_brands.sql` and no endpoint could add to it, so onboarding a marque meant a migration.
 * These close that: taxonomy is data, and administrators who hold `taxonomy.create` maintain it.
 */
export const brandSchema = z.object({
  name: z.string().trim().min(1).max(160),
  kind: z.enum(["car_make", "yacht_builder", "aircraft_manufacturer", "watch_brand", "property_developer"]),
  description: z.string().trim().max(4000).optional().nullable(),
  logoUrl: z.string().trim().max(500).optional().nullable(),
  websiteUrl: z.string().trim().max(255).optional().nullable(),
  countryId: z.coerce.number().int().positive().optional().nullable(),
  foundedYear: z.coerce.number().int().min(1600).max(2200).optional().nullable(),
  isLuxury: z.boolean().optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.coerce.number().int().min(0).max(10000).optional(),
});

export const brandModelSchema = z.object({
  brandId: z.string().trim().max(60),
  name: z.string().trim().min(1).max(160),
  parentId: z.string().trim().max(60).optional().nullable(),
  referenceCode: z.string().trim().max(80).optional().nullable(),
  bodyType: z.string().trim().max(60).optional().nullable(),
  productionStartYear: z.coerce.number().int().min(1600).max(2200).optional().nullable(),
  productionEndYear: z.coerce.number().int().min(1600).max(2200).optional().nullable(),
  isActive: z.boolean().optional(),
});

export async function upsertBrand({ identifier, payload }) {
  return withTransaction(async (connection) => {
    const columns = {
      name: payload.name,
      kind: payload.kind,
      description: payload.description ?? null,
      logo_url: payload.logoUrl ?? null,
      website_url: payload.websiteUrl ?? null,
      country_id: payload.countryId ?? null,
      founded_year: payload.foundedYear ?? null,
      is_luxury: payload.isLuxury ? 1 : 0,
      is_active: payload.isActive === false ? 0 : 1,
      sort_order: payload.sortOrder ?? 0,
    };

    if (identifier) {
      const brand = await queryOne(
        "SELECT id, public_id FROM brands WHERE (public_id = ? OR slug = ?) AND deleted_at IS NULL LIMIT 1",
        [identifier, identifier],
        connection
      );
      if (!brand) throw AppError.notFound("That brand was not found.");
      const keys = Object.keys(columns);
      await execute(
        `UPDATE brands SET ${keys.map((key) => `${key} = ?`).join(", ")}, updated_at = NOW(3) WHERE id = ?`,
        [...keys.map((key) => columns[key]), brand.id],
        connection
      );
      return { id: brand.public_id, updated: true };
    }

    // Slugs are the public URL segment for a brand, so a collision is a real conflict rather
    // than something to paper over with a suffix.
    const slug = slugify(payload.name).slice(0, 160);
    const clash = await queryValue("SELECT id FROM brands WHERE slug = ? AND kind = ?", [slug, payload.kind], connection);
    if (clash) throw AppError.conflict("A brand with that name already exists in this category.");

    const publicId = ulid();
    const keys = Object.keys(columns);
    await execute(
      `INSERT INTO brands (public_id, slug, ${keys.join(", ")}, created_at, updated_at)
       VALUES (?, ?, ${keys.map(() => "?").join(", ")}, NOW(3), NOW(3))`,
      [publicId, slug, ...keys.map((key) => columns[key])],
      connection
    );
    return { id: publicId, created: true };
  });
}

export async function archiveBrand({ identifier }) {
  const brand = await queryOne(
    "SELECT id, public_id FROM brands WHERE (public_id = ? OR slug = ?) AND deleted_at IS NULL LIMIT 1",
    [identifier, identifier]
  );
  if (!brand) throw AppError.notFound("That brand was not found.");
  const live = await queryValue("SELECT COUNT(*) FROM listings WHERE brand_id = ? AND deleted_at IS NULL", [brand.id]);
  if (Number(live) > 0) throw AppError.conflict(`${live} listings still use this brand.`);
  await execute("UPDATE brands SET deleted_at = NOW(3), is_active = 0 WHERE id = ?", [brand.id]);
  return { id: brand.public_id, archived: true };
}

export async function upsertBrandModel({ identifier, payload }) {
  return withTransaction(async (connection) => {
    const brand = await queryOne(
      "SELECT id FROM brands WHERE (public_id = ? OR slug = ?) AND deleted_at IS NULL LIMIT 1",
      [payload.brandId, payload.brandId],
      connection
    );
    if (!brand) throw AppError.validation("Some information is invalid.", { brandId: "That brand was not found." });

    let parentId = null;
    if (payload.parentId) {
      const parent = await queryOne(
        "SELECT id, brand_id FROM brand_models WHERE (id = ? OR slug = ?) LIMIT 1",
        [/^\d+$/.test(String(payload.parentId)) ? Number(payload.parentId) : 0, String(payload.parentId)],
        connection
      );
      // A model whose parent belongs to a different marque would make the catalogue tree lie.
      if (!parent || String(parent.brand_id) !== String(brand.id)) {
        throw AppError.validation("Some information is invalid.", { parentId: "That parent model belongs to a different brand." });
      }
      parentId = parent.id;
    }

    if (payload.productionEndYear && payload.productionStartYear && payload.productionEndYear < payload.productionStartYear) {
      throw AppError.validation("Some information is invalid.", {
        productionEndYear: "Production cannot end before it starts.",
      });
    }

    const columns = {
      brand_id: brand.id,
      parent_id: parentId,
      name: payload.name,
      reference_code: payload.referenceCode ?? null,
      body_type: payload.bodyType ?? null,
      production_start_year: payload.productionStartYear ?? null,
      production_end_year: payload.productionEndYear ?? null,
      is_active: payload.isActive === false ? 0 : 1,
    };

    if (identifier) {
      const model = await queryOne(
        "SELECT id FROM brand_models WHERE id = ? OR slug = ? LIMIT 1",
        [/^\d+$/.test(String(identifier)) ? Number(identifier) : 0, String(identifier)],
        connection
      );
      if (!model) throw AppError.notFound("That model was not found.");
      const keys = Object.keys(columns);
      await execute(
        `UPDATE brand_models SET ${keys.map((key) => `${key} = ?`).join(", ")}, updated_at = NOW(3) WHERE id = ?`,
        [...keys.map((key) => columns[key]), model.id],
        connection
      );
      return { id: String(model.id), updated: true };
    }

    const slug = slugify(payload.name).slice(0, 160);
    const clash = await queryValue("SELECT id FROM brand_models WHERE brand_id = ? AND slug = ?", [brand.id, slug], connection);
    if (clash) throw AppError.conflict("That brand already has a model with this name.");

    const keys = Object.keys(columns);
    const result = await execute(
      `INSERT INTO brand_models (slug, ${keys.join(", ")}, created_at, updated_at)
       VALUES (?, ${keys.map(() => "?").join(", ")}, NOW(3), NOW(3))`,
      [slug, ...keys.map((key) => columns[key])],
      connection
    );
    return { id: String(result.insertId), created: true };
  });
}

export async function archiveBrandModel({ identifier }) {
  const model = await queryOne(
    "SELECT id FROM brand_models WHERE id = ? OR slug = ? LIMIT 1",
    [/^\d+$/.test(String(identifier)) ? Number(identifier) : 0, String(identifier)]
  );
  if (!model) throw AppError.notFound("That model was not found.");
  const live = await queryValue("SELECT COUNT(*) FROM listings WHERE brand_model_id = ? AND deleted_at IS NULL", [model.id]);
  if (Number(live) > 0) throw AppError.conflict(`${live} listings still use this model.`);
  await execute("UPDATE brand_models SET is_active = 0 WHERE id = ?", [model.id]);
  return { id: String(model.id), archived: true };
}
