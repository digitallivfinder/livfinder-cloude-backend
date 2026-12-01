import { execute, query, queryOne, queryValue } from "../../db/query.js";
import { AppError } from "../../utils/errors.js";
import { ulid } from "../../utils/ids.js";
import { getSettingsDocument } from "../admin/admin.settings.js";
import { emailAccount } from "../email/send.js";
import logger from "../../config/logger.js";

/**
 * Reviews of a company or an agent, written by signed-in members on the public profile.
 *
 * - One review per member per company or agent (uq_reviews_author, 0088); they can edit it while
 *   it waits for moderation, and a change to a published review goes back for moderation.
 * - Nobody reviews their own company or themselves.
 * - "Verified client" means the member has contacted that company through Livfinder (a lead).
 * - The reviewed company approves it: its account owner or a manager, in the portal's Reviews page
 *   (owner, 2026-11-26 — not its agents, not Livfinder). Livfinder admins can hide, unhide or delete
 *   any review. Admin → General Settings → Review Publishing Mode "auto" skips the approval.
 * - A company's rating counts its own reviews and its agents' — what its profile shows.
 */

export const REVIEW_SUBJECTS = Object.freeze(["company", "agent"]);

async function publishingMode() {
  try {
    const { document } = await getSettingsDocument("admin_general");
    return document?.leadsReviews?.reviewApprovalMode === "auto" ? "auto" : "manual";
  } catch {
    return "manual";
  }
}

/** The company or agent a review is about, by its public slug — only live public profiles. */
export async function resolveReviewSubject(type, slug) {
  if (type === "company") {
    const row = await queryOne(
      // Only a company whose public page exists (the same view the profile page reads).
      `SELECT o.id, o.account_id, o.name FROM organizations o JOIN v_public_organizations v ON v.id = o.id
        WHERE o.slug = ? LIMIT 1`,
      [slug]
    );
    return row ? { subjectType: "organization", subjectId: row.id, organizationId: row.id, accountId: row.account_id, agentId: null, name: row.name } : null;
  }
  if (type === "agent") {
    const row = await queryOne(
      `SELECT a.id, a.organization_id, a.display_name, a.first_name, a.last_name, o.account_id
         FROM agents a JOIN v_public_agents v ON v.id = a.id
         LEFT JOIN organizations o ON o.id = a.organization_id
        WHERE a.slug = ? LIMIT 1`,
      [slug]
    );
    if (!row) return null;
    const name = row.display_name || [row.first_name, row.last_name].filter(Boolean).join(" ");
    return { subjectType: "agent", subjectId: row.id, organizationId: row.organization_id, accountId: row.account_id, agentId: row.id, name };
  }
  return null;
}

/** Whether the member works for the company (or is the agent) they are trying to review. */
async function isOwnProfile(userId, subject) {
  if (subject.agentId) {
    const own = await queryValue("SELECT 1 FROM agents WHERE id = ? AND user_id = ? LIMIT 1", [subject.agentId, userId]);
    if (own) return true;
  }
  if (!subject.organizationId) return false;
  const agent = await queryValue(
    "SELECT 1 FROM agents WHERE organization_id = ? AND user_id = ? AND deleted_at IS NULL LIMIT 1",
    [subject.organizationId, userId]
  );
  if (agent) return true;
  if (!subject.accountId) return false;
  const member = await queryValue(
    `SELECT 1 FROM account_members WHERE account_id = ? AND user_id = ? AND status = 'active'
     UNION SELECT 1 FROM accounts WHERE id = ? AND owner_user_id = ? LIMIT 1`,
    [subject.accountId, userId, subject.accountId, userId]
  );
  return Boolean(member);
}

/** The member has contacted this company (or agent) through Livfinder: a lead under their login or email. */
async function hasContacted(user, subject) {
  const scope = subject.agentId ? "(l.owner_agent_id = ? OR l.organization_id = ?)" : "l.organization_id = ?";
  const scopeParams = subject.agentId ? [subject.agentId, subject.organizationId ?? 0] : [subject.organizationId];
  const found = await queryValue(
    `SELECT 1 FROM leads l
      WHERE ${scope} AND l.deleted_at IS NULL AND (l.user_id = ? OR (l.email IS NOT NULL AND l.email = ?)) LIMIT 1`,
    [...scopeParams, user.id, user.email || ""]
  );
  return Boolean(found);
}

function serializeOwnReview(row) {
  if (!row) return null;
  return {
    id: row.public_id,
    rating: Number(row.rating),
    title: row.title || "",
    body: row.body || "",
    status: row.status,
    verified: Boolean(row.is_verified_transaction),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}

/** What the review form needs to know about the signed-in member and this profile. */
export async function reviewEligibility({ user, type, slug }) {
  const subject = await resolveReviewSubject(type, slug);
  if (!subject) throw AppError.notFound("That profile is not available.");
  const [own, existing] = await Promise.all([
    isOwnProfile(user.id, subject),
    queryOne(
      `SELECT public_id, rating, title, body, status, is_verified_transaction, created_at FROM reviews
        WHERE author_user_id = ? AND subject_type = ? AND subject_id = ? AND deleted_at IS NULL LIMIT 1`,
      [user.id, subject.subjectType, subject.subjectId]
    ),
  ]);
  return { canReview: !own, reason: own ? "own_profile" : null, review: serializeOwnReview(existing), subjectName: subject.name };
}

const displayName = (user) =>
  [user.firstName, user.lastName].filter(Boolean).join(" ").trim() || user.displayName || "Livfinder member";

/** Writes (or rewrites) the member's review. Returns `{ id, status }`. */
export async function submitReview({ user, type, slug, rating, title, body }) {
  const subject = await resolveReviewSubject(type, slug);
  if (!subject) throw AppError.notFound("That profile is not available.");
  if (await isOwnProfile(user.id, subject)) {
    throw AppError.forbidden("You cannot review your own company or profile.");
  }
  const [mode, contacted, existing] = await Promise.all([
    publishingMode(),
    hasContacted(user, subject),
    queryOne(
      "SELECT id, public_id, status FROM reviews WHERE author_user_id = ? AND subject_type = ? AND subject_id = ? AND deleted_at IS NULL LIMIT 1",
      [user.id, subject.subjectType, subject.subjectId]
    ),
  ]);
  if (existing && ["rejected", "hidden"].includes(existing.status)) {
    throw new AppError("Your review of this profile was not published, so it cannot be changed. Contact support@livfinder.com.", { status: 409, code: "REVIEW_CLOSED" });
  }
  const status = mode === "auto" ? "published" : "pending";
  const author = displayName(user);

  let publicId;
  if (existing) {
    publicId = existing.public_id;
    await execute(
      `UPDATE reviews SET rating = ?, title = ?, body = ?, status = ?, is_verified_transaction = ?,
              author_name = ?, published_at = IF(? = 'published', NOW(3), NULL),
              moderated_by_user_id = NULL, moderated_at = NULL, moderation_note = NULL
        WHERE id = ?`,
      [rating, title || null, body, status, contacted ? 1 : 0, author, status, existing.id]
    );
  } else {
    publicId = ulid();
    await execute(
      `INSERT INTO reviews
         (public_id, subject_type, subject_id, organization_id, author_user_id, author_name, author_email,
          rating, title, body, status, is_verified_transaction, published_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, IF(? = 'published', NOW(3), NULL), NOW(3))`,
      [publicId, subject.subjectType, subject.subjectId, subject.organizationId, user.id, author, user.email || null,
        rating, title || null, body, status, contacted ? 1 : 0, status]
    );
  }

  await refreshReviewCounters(subject);
  if (status === "published") {
    await notifyReviewPublished(publicId);
  } else {
    await notifyReviewPending(publicId);
  }
  return { id: publicId, status, verified: contacted, updated: Boolean(existing) };
}

/**
 * Recounts one agent's and one company's published reviews into `review_count` / `rating_avg`
 * straight away; the nightly `sp_refresh_entity_counters` uses the same rule (0088).
 */
export async function refreshReviewCounters({ organizationId = null, agentId = null } = {}) {
  if (agentId) {
    await execute(
      `UPDATE agents a
          SET a.review_count = (SELECT COUNT(*) FROM reviews r WHERE r.subject_type = 'agent' AND r.subject_id = a.id AND r.status = 'published' AND r.deleted_at IS NULL),
              a.rating_avg = (SELECT AVG(r.rating) FROM reviews r WHERE r.subject_type = 'agent' AND r.subject_id = a.id AND r.status = 'published' AND r.deleted_at IS NULL)
        WHERE a.id = ?`,
      [agentId]
    );
  }
  if (organizationId) {
    const scope = `r.status = 'published' AND r.deleted_at IS NULL
      AND ((r.subject_type = 'organization' AND r.subject_id = o.id) OR (r.subject_type = 'agent' AND r.organization_id = o.id))`;
    await execute(
      `UPDATE organizations o
          SET o.review_count = (SELECT COUNT(*) FROM reviews r WHERE ${scope}),
              o.rating_avg = (SELECT AVG(r.rating) FROM reviews r WHERE ${scope})
        WHERE o.id = ?`,
      [organizationId]
    );
  }
}

/** Counters for the company / agent a review (by internal id or public id) belongs to. */
export async function refreshCountersForReview(identifier) {
  const row = await queryOne(
    "SELECT subject_type, subject_id, organization_id FROM reviews WHERE id = ? OR public_id = ? LIMIT 1",
    [Number(identifier) || 0, String(identifier)]
  );
  if (!row) return;
  await refreshReviewCounters({
    organizationId: row.subject_type === "organization" ? row.subject_id : row.organization_id,
    agentId: row.subject_type === "agent" ? row.subject_id : null,
  });
}

/** "You have a new review" to the company's owners and managers (and the agent reviewed), once per review. */
export async function notifyReviewPublished(publicId) {
  const row = await queryOne(
    `SELECT r.public_id, r.subject_type, r.subject_id, r.organization_id, r.rating, r.body, r.author_name, o.account_id
       FROM reviews r
       LEFT JOIN organizations o ON o.id = IF(r.subject_type = 'organization', r.subject_id, r.organization_id)
      WHERE r.public_id = ? AND r.status = 'published' LIMIT 1`,
    [publicId]
  );
  if (!row) return 0;
  const parts = String(row.author_name || "").trim().split(/\s+/).filter(Boolean);
  const author = parts.length > 1 ? `${parts[0]} ${parts.at(-1)[0]}.` : parts[0] || "A client";
  try {
    return await emailAccount(
      {
        accountId: row.account_id || null,
        organizationId: row.subject_type === "organization" ? row.subject_id : row.organization_id,
        agentId: row.subject_type === "agent" ? row.subject_id : null,
      },
      "reviews.received",
      { rating: Number(row.rating), body: row.body || "", author },
      { dedupeKey: `review-published:${row.public_id}` }
    );
  } catch (error) {
    logger.warn({ err: error, review: publicId }, "review email failed");
    return 0;
  }
}

/** "A review is waiting for your approval" to the company's owner and managers (never its agents). */
export async function notifyReviewPending(publicId) {
  const row = await queryOne(
    `SELECT r.public_id, r.subject_type, r.subject_id, r.organization_id, r.rating, r.body, r.author_name, o.account_id,
            a.display_name AS agent_name, a.user_id AS agent_user_id
       FROM reviews r
       LEFT JOIN organizations o ON o.id = IF(r.subject_type = 'organization', r.subject_id, r.organization_id)
       LEFT JOIN agents a ON r.subject_type = 'agent' AND a.id = r.subject_id
      WHERE r.public_id = ? AND r.status = 'pending' LIMIT 1`,
    [publicId]
  );
  if (!row) return 0;
  const parts = String(row.author_name || "").trim().split(/\s+/).filter(Boolean);
  const author = parts.length > 1 ? `${parts[0]} ${parts.at(-1)[0]}.` : parts[0] || "A client";
  // An individual seller's account is the agent's own: their owner is the approver.
  const accountId = row.account_id
    || (row.agent_user_id ? await queryValue("SELECT account_id FROM account_members WHERE user_id = ? AND role = 'owner' AND status = 'active' LIMIT 1", [row.agent_user_id]) : null);
  if (!accountId) return 0;
  try {
    return await emailAccount(
      { accountId, organizationId: null, agentId: null, roles: ["owner", "manager"] },
      "reviews.pending",
      { rating: Number(row.rating), body: row.body || "", author, about: row.subject_type === "agent" ? row.agent_name : null },
      { dedupeKey: `review-pending:${row.public_id}:${Date.now()}` }
    );
  } catch (error) {
    logger.warn({ err: error, review: publicId }, "review approval email failed");
    return 0;
  }
}
