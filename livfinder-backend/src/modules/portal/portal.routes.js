import { publishBookingChange } from "../calendar/calendar.service.js";
import { applyColumnFilters, csvList, locationAtAnyTier } from "../../utils/columnFilters.js";
import { lookupOptions } from "../admin/admin.lookup.js";
import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../middleware/errors.js";
import { validate, q } from "../../middleware/validation.js";
import { writeLimiter } from "../../middleware/rateLimit.js";
import { holdsPortal, requireAuth, requireAccount, requireAccountCapability, requirePortal } from "../../middleware/auth.js";
import { AppError } from "../../utils/errors.js";
import { CATEGORY_DEFINITIONS, resolveCategory } from "../../utils/categories.js";

import { ownAgentClause } from "../../utils/tenantScope.js";
import { listResponse, detailResponse } from "../../utils/http.js";
import { auditFromRequest } from "../system/audit.service.js";
import { requireAccountId, requireOrganizationId, assertListingAccess, assertListingAction, restrictedAgentId, statusAction } from "./authorization.js";
import { categoryRecordsClause, ownAgentFor } from "./portalAccess.js";
import { refreshCountersForReview } from "../reviews/reviews.service.js";
import * as portalRepo from "./portal.repository.js";
import * as engagement from "./engagement.repository.js";
import * as listingsService from "../listings/listings.service.js";
import * as listingsRepo from "../listings/listings.repository.js";
import * as profileService from "./profile.service.js";
import * as teamInvitations from "../accounts/teamInvitation.service.js";
import * as organizationService from "./organization.service.js";
import * as settingsService from "./settings.service.js";
import { createListingSchema, updateListingSchema, listingStatusSchema } from "../listings/listings.schemas.js";
import { listListingMedia } from "../media/listingMedia.service.js";
import { query, queryOne, execute, callProcedure } from "../../db/query.js";
import { developmentSchema, upsertDevelopment } from "../admin/admin.mutations.js";
import { getAdminDevelopment } from "../admin/admin.catalog.js";
import { developmentAttachments } from "../projects/developmentAttachments.service.js";
import { withTransaction } from "../../db/transaction.js";
import { ulid } from "../../utils/ids.js";
import { assignPlanToAccount } from "../accounts/accounts.service.js";
import * as addons from "../accounts/addons.service.js";
import { openRevisionSummary } from "../listings/listingRevisions.service.js";
import { emitLeadEvent } from "../leads/webhooks.service.js";
import { syncLeadWithInquiry } from "../leads/portalLeads.service.js";
import { beginDeveloperChange, openProjectRevisionSummary } from "../projects/projectRevisions.service.js";
import { createInvoiceCheckout } from "../system/payments.service.js";
import env from "../../config/env.js";
import { API_SCOPES } from "../../middleware/apiClient.js";
import * as importsRepo from "../imports/imports.repository.js";
import { computeListingQuality } from "../quality/listingQuality.js";
import { agentQualities } from "../quality/profileQuality.js";
import { loadOptionSets } from "../options/optionSets.js";
import { rootIdFor } from "../admin/admin.shared.js";
import "../options/filterOptionSets.js";
import { accountPackage, dismissPackagePrompt, packageAudiences } from "../accounts/entitlement.js";

/** Whether an agent reference (id or public id) is the caller's own agent profile. */
const isOwnAgent = (req, value) => Boolean(req.auth.agent) && [String(req.auth.agent.id), String(req.auth.agent.public_id)].includes(String(value));
const sameAgent = (currentId, value, currentPublicId) => (value === null || value === "" ? !currentId : [String(currentId), String(currentPublicId)].includes(String(value)));
const agentPublicId = async (id) => (id ? (await queryOne("SELECT public_id FROM agents WHERE id = ?", [id]))?.public_id ?? null : null);

const DEVELOPMENTS_ROOT = CATEGORY_DEFINITIONS.find((definition) => definition.listingType === "real-estate-developments").rootId;

const router = Router();

// Everything below this line requires a signed-in caller with an active
// membership. Nothing in the portal is reachable without one.
router.use(requireAuth, requireAccount);

const scope = (req) => ({
  accountId: requireAccountId(req),
  organizationId: req.auth.activeMembership?.organization_id ?? null,
  userId: req.auth.user.id,
  agentId: req.auth.agent?.id ?? null,
});

const listQuery = z
  .object({
    // 10,000 like the other portal lists: a 16,529-listing account has 3,306 pages at 5 a page.
    page: z.coerce.number().int().min(1).max(10_000).optional(),
    pageSize: z.coerce.number().int().min(1).max(100).optional(),
    status: z.string().trim().max(40).optional(),
    category: z.string().trim().max(40).optional(),
    search: z.string().trim().max(200).optional(),
    sort: z.string().trim().max(40).optional(),
    listing: z.string().trim().max(64).optional(),
    from: z.string().trim().max(30).optional(),
    to: z.string().trim().max(30).optional(),
    view: z.string().trim().max(20).optional(),
    location: z.string().trim().max(120).optional(),
    filter: z.string().trim().max(30).optional(),
    conversationId: z.string().trim().max(64).optional(),
  })
  .partial()
  // Table header filters add their own keys per list; each list function reads only the keys its
  // filter spec names and binds every value, so any other key is inert.
  .catchall(z.string().trim().max(400));

/* -------------------------------------------------------------------------- */
/* Header filter dropdowns                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The option lists behind the portal's table header filters, by set name (see modules/options).
 * Only sets registered for the portal are answered.
 */
router.get(
  "/options",
  validate({ query: z.object({ sets: z.string().trim().min(1).max(2000) }) }),
  asyncHandler(async (req, res) => res.json({ data: await loadOptionSets(csvList(q(req).sets, 60), "portal") }))
);

/**
 * Search-as-you-type options for the portal's table header filters. Places are public data (the
 * same search the admin uses, with each place's full path); agents are only the caller's own
 * company's. `{ value, label, description, image }` per option, as the filter component reads.
 */
router.get(
  "/lookup/:kind",
  validate({
    params: z.object({ kind: z.enum(["location", "agent", "listing"]) }),
    query: z.object({ q: z.string().trim().max(100).optional(), ids: z.string().trim().max(4000).optional(), types: z.string().trim().max(100).optional() }),
  }),
  asyncHandler(async (req, res) => {
    const { q: text = "", ids = "", types = "" } = q(req) || {};
    if (req.params.kind === "location") return res.json({ data: await lookupOptions("location", { q: text, ids, types }) });
    if (req.params.kind === "listing") {
      // This account's own listings (or developments), by title or reference; `types` keeps to one category.
      const { accountId, organizationId } = scope(req);
      const wanted = csvList(ids, 100);
      const category = csvList(types)[0] ?? "";
      if (category === "real-estate-developments") {
        const rows = await query(
          `SELECT p.public_id, p.name, p.cover_image_url FROM projects p
            WHERE p.organization_id = ? AND p.deleted_at IS NULL
              ${wanted.length ? `AND p.public_id IN (${wanted.map(() => "?").join(", ")})` : text ? "AND p.name LIKE ?" : ""}
            ORDER BY p.created_at DESC LIMIT 30`,
          [organizationId ?? 0, ...(wanted.length ? wanted : text ? [`%${text}%`] : [])]
        );
        return res.json({ data: rows.map((row) => ({ value: row.public_id, label: row.name, description: "Development", image: row.cover_image_url })) });
      }
      const rootId = category ? rootIdFor(category) : null;
      const rows = await query(
        `SELECT l.public_id, l.title, l.reference, l.cover_image_url FROM listings l
          WHERE l.account_id = ? AND l.deleted_at IS NULL ${rootId ? "AND l.root_category_id = ?" : ""}
            ${wanted.length ? `AND l.public_id IN (${wanted.map(() => "?").join(", ")})` : text ? "AND (l.title LIKE ? OR l.reference LIKE ?)" : ""}
          ORDER BY l.created_at DESC LIMIT 30`,
        [accountId, ...(rootId ? [rootId] : []), ...(wanted.length ? wanted : text ? [`%${text}%`, `%${text}%`] : [])]
      );
      return res.json({ data: rows.map((row) => ({ value: row.public_id, label: row.title, description: row.reference, image: row.cover_image_url })) });
    }
    const { organizationId } = scope(req);
    if (!organizationId) return res.json({ data: [] });
    const wanted = csvList(ids, 100);
    const rows = await query(
      `SELECT a.public_id, a.display_name, a.photo_url, a.title FROM agents a
        WHERE a.organization_id = ? AND a.deleted_at IS NULL
          ${wanted.length ? `AND a.public_id IN (${wanted.map(() => "?").join(", ")})` : text ? "AND a.display_name LIKE ?" : ""}
        ORDER BY a.display_name ASC LIMIT 30`,
      [organizationId, ...(wanted.length ? wanted : text ? [`%${text}%`] : [])]
    );
    return res.json({ data: rows.map((row) => ({ value: row.public_id, label: row.display_name, description: row.title || "Agent", image: row.photo_url })) });
  })
);

/* -------------------------------------------------------------------------- */
/* Dashboard                                                                   */
/* -------------------------------------------------------------------------- */

router.get(
  "/dashboard",
  asyncHandler(async (req, res) => {
    const { accountId, organizationId } = scope(req);
    return res.json(detailResponse(await portalRepo.accountDashboard({ accountId, organizationId, agentId: ownAgentFor(req, "main:dashboard") })));
  })
);

/* -------------------------------------------------------------------------- */
/* Listings                                                                    */
/* -------------------------------------------------------------------------- */

router.get(
  "/listings",
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const params = q(req);
    const { accountId } = scope(req);
    // Only the categories the member's role views, and their own listings where it does not
    // hold All records (portalPermissions.js).
    const records = categoryRecordsClause(req.auth.activeMembership, "listings", {
      rootColumn: "l.root_category_id",
      own: { sql: "(l.agent_id = ? OR l.created_by_user_id = ?)", params: [req.auth.agent?.id ?? 0, req.auth.user.id] },
    });
    const { status, category, search, sort, page, pageSize, ...columnFilters } = params;
    const result = await portalRepo.listAccountListings({
      // Header filters first: the account and agent scope below always win.
      ...columnFilters,
      accountId,
      status: status || "all",
      category: category || "all",
      search: search || "",
      sort: sort || "newest",
      page: page || 1,
      pageSize: pageSize || 5,
      records,
    });
    return res.json({
      ...listResponse(result.data, { page: result.page, pageSize: result.pageSize, total: result.total }),
      counts: result.counts,
      overview: result.overview,
    });
  })
);

router.get(
  "/listings/:id",
  asyncHandler(async (req, res) => {
    const listing = await assertListingAccess(req, req.params.id, "view");
    const detail = await listingsRepo.getListingDetail({ id: listing.id }, { source: "any", includePrivate: true });
    const media = await listListingMedia(listing.id, { includePrivate: true });
    const summary = await portalRepo.getAccountListing({ accountId: listing.account_id, identifier: listing.public_id });
    return res.json(
      detailResponse({
        ...detail.detail,
        status: listing.status,
        moderationStatus: listing.moderation_status,
        // The owner's own listing is the one place this belongs — admin already
        // knows why it rejected something. Never leaked outside `rejected`, so a
        // stale value from a listing's earlier lifecycle can't resurface later.
        rejectionReason: listing.moderation_status === "rejected" ? listing.rejection_reason || null : null,
        media,
        gallery: media,
        summary: summary ? portalRepo.serializePortalListing(summary) : null,
        pendingChanges: await openRevisionSummary(listing.id),
        // The quality score and what would raise it (the Quality Score tab).
        quality: await computeListingQuality(listing.id),
      })
    );
  })
);

router.post(
  "/listings",
  requirePortal((req) => `${resolveCategory(req.body?.category)?.listingType ?? "none"}:listings:listings:create`),
  writeLimiter,
  requireAccountCapability("can_manage_listings"),
  validate({ body: createListingSchema }),
  asyncHandler(async (req, res) => {
    const { accountId, organizationId, userId, agentId } = scope(req);

    // The plan's storage and live limits are enforced by `createListing`; the form's own count
    // is advisory.

    // Companies and individuals alike list only in a category they have been approved for.
    await organizationService.assertCategoryAccess({ organizationId, accountId, category: req.body.category });
    // Giving the new listing to someone else is the category's Assign agent.
    const type = resolveCategory(req.body?.category)?.listingType;
    if (req.body.agentId && !isOwnAgent(req, req.body.agentId) && !holdsPortal(req, `${type}:listings:assign:edit`)) {
      throw AppError.forbidden("Your role does not allow assigning listings to other agents.");
    }
    if (req.body.status === "pending_review" && !holdsPortal(req, `${type}:listings:status:submit`)) {
      throw AppError.forbidden("Your role does not allow submitting listings for review.");
    }

    const created = await listingsService.createListing({
      payload: req.body,
      accountId,
      userId,
      organizationId,
      agentId,
      ip: req.ip,
    });

    await auditFromRequest(req, {
      action: "listing.created",
      subjectType: "listing",
      subjectId: created.listingId,
      subjectLabel: req.body.title,
      metadata: { category: req.body.category, status: created.status },
    });

    const summary = await portalRepo.getAccountListing({ accountId, identifier: created.publicId });
    return res.status(201).json(detailResponse(portalRepo.serializePortalListing(summary)));
  })
);

router.patch(
  "/listings/:id",
  writeLimiter,
  requireAccountCapability("can_manage_listings"),
  validate({ body: updateListingSchema }),
  asyncHandler(async (req, res) => {
    const listing = await assertListingAccess(req, req.params.id, "edit");
    // A status in the same save (the form's Submit for review) and a new agent need their own keys.
    if (req.body.status) assertListingAction(req, listing, statusAction(listing.status, req.body.status));
    if (req.body.agentId !== undefined && !sameAgent(listing.agent_id, req.body.agentId, await agentPublicId(listing.agent_id))) {
      assertListingAction(req, listing, "assign");
    }
    const { accountId, organizationId, userId } = scope(req);
    const isOwner = !req.auth.platform.roles.length;
    const edited = Object.keys(req.body).some((key) => key !== "status");
    // A live listing the owner changes keeps its approved version on the site while the change
    // waits for a moderator (captured before the edit is written); any other listing takes the
    // edit form's "Save draft" / "Submit for review" choice. A platform user editing through the
    // portal is not the owner and changes no status here.
    if (isOwner && edited) await listingsService.holdOwnerChange({ listingId: listing.id, userId, reason: "Details edited" });
    await listingsService.updateListing({ listing, payload: req.body, userId, accountId, organizationId });
    const statusChange = !isOwner
      ? { changed: false }
      : await listingsService.applyOwnerEditStatus({ listing, requestedStatus: req.body.status, edited, userId });
    await auditFromRequest(req, {
      action: "listing.updated",
      subjectType: "listing",
      subjectId: listing.id,
      subjectLabel: listing.title,
      changes: req.body,
      ...(statusChange.changed ? { metadata: { statusChange } } : {}),
    });
    const summary = await portalRepo.getAccountListing({ accountId: listing.account_id, identifier: listing.public_id });
    return res.json(detailResponse(portalRepo.serializePortalListing(summary)));
  })
);

router.patch(
  "/listings/:id/status",
  writeLimiter,
  requireAccountCapability("can_manage_listings"),
  validate({ body: listingStatusSchema }),
  asyncHandler(async (req, res) => {
    const listing = await assertListingAccess(req, req.params.id, "view");
    // The change's own key: Submit for review, Take offline, Mark sold / rented, Restore, Archive.
    assertListingAction(req, listing, statusAction(listing.status, req.body.status));
    // Publishing is a moderator action; the portal may submit for review.
    if (req.body.status === "active" && !req.auth.platform.roles.length) {
      throw AppError.forbidden("Listings become live after review. Submit it for review instead.");
    }
    const result = await listingsService.changeListingStatus({
      listing,
      toStatus: req.body.status,
      reason: req.body.reason,
      userId: req.auth.user.id,
    });
    await auditFromRequest(req, {
      action: "listing.status_changed",
      subjectType: "listing",
      subjectId: listing.id,
      changes: result,
    });
    const summary = await portalRepo.getAccountListing({ accountId: listing.account_id, identifier: listing.public_id });
    return res.json(detailResponse(portalRepo.serializePortalListing(summary)));
  })
);

router.delete(
  "/listings/:id",
  writeLimiter,
  requireAccountCapability("can_manage_listings"),
  asyncHandler(async (req, res) => {
    const listing = await assertListingAccess(req, req.params.id, "delete");
    // A listing is archived, never destroyed: inquiries, offers and audit rows
    // reference it.
    await listingsService.archiveListing({ listing, userId: req.auth.user.id, reason: req.body?.reason });
    await auditFromRequest(req, { action: "listing.archived", subjectType: "listing", subjectId: listing.id });
    return res.json(detailResponse({ archived: true, id: listing.public_id }));
  })
);

/* -------------------------------------------------------------------------- */
/* Inquiries, leads, messages                                                  */
/* -------------------------------------------------------------------------- */

router.get(
  "/inquiries",
  requirePortal("engagement:inquiries:inquiries:view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const params = q(req);
    const { accountId, organizationId } = scope(req);
    // An agent-role member sees only the inquiries for their own listings or assigned to them.
    const result = await engagement.listInquiries({ ...params, accountId, organizationId, agentId: ownAgentFor(req, "engagement:inquiries") });
    return res.json({
      ...listResponse(result.data, { page: result.page, pageSize: result.pageSize, total: result.total }),
      counts: result.counts,
      listings: result.listings,
    });
  })
);

router.patch(
  "/inquiries/:id",
  requirePortal("engagement:inquiries:inquiries:edit"),
  writeLimiter,
  requireAccountCapability("can_manage_leads"),
  validate({
    body: z.object({
      // Every `inquiries.status` value: viewing_scheduled and negotiating were readable but not settable.
      status: z.enum(["new", "contacted", "qualified", "viewing_scheduled", "negotiating", "won", "lost", "closed", "spam"]).optional(),
      priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
      assignedAgentId: z.string().max(64).nullable().optional(),
      note: z.string().trim().max(2000).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const { accountId, organizationId, userId } = scope(req);
    const ownAgent = ownAgentClause({ organizationId, userId });
    const agentId = ownAgentFor(req, "engagement:inquiries");
    const own = agentId != null ? engagement.agentInquiryClause("inquiries", agentId) : { sql: "1 = 1", params: [] };
    const inquiry = await queryOne(
      `SELECT id, public_id, status FROM inquiries
        WHERE public_id = ? AND (account_id = ? OR organization_id = ?) AND ${own.sql} AND deleted_at IS NULL`,
      [req.params.id, accountId, organizationId, ...own.params]
    );
    if (!inquiry) throw AppError.notFound("That inquiry was not found.");

    await withTransaction(async (connection) => {
      const assignments = [];
      const params = [];
      if (req.body.status) {
        assignments.push("status = ?");
        params.push(req.body.status === "spam" ? "lost" : req.body.status);
        if (req.body.status === "spam") assignments.push("is_spam = 1");
        if (req.body.status !== "new") assignments.push("first_response_at = COALESCE(first_response_at, NOW(3))");
      }
      if (req.body.priority) {
        assignments.push("priority = ?");
        params.push(req.body.priority);
      }
      if (req.body.assignedAgentId !== undefined) {
        const agent = req.body.assignedAgentId
          ? await queryOne(
              `SELECT id FROM agents WHERE public_id = ? AND ${ownAgent.sql} AND deleted_at IS NULL`,
              [req.body.assignedAgentId, ...ownAgent.params],
              connection
            )
          : null;
        if (req.body.assignedAgentId && !agent) {
          throw AppError.validation("Some information is invalid.", { assignedAgentId: "That agent is not on this account." });
        }
        assignments.push("assigned_to_agent_id = ?", "assigned_at = NOW(3)");
        params.push(agent?.id ?? null);
      }
      assignments.push("last_activity_at = NOW(3)");

      await execute(`UPDATE inquiries SET ${assignments.join(", ")} WHERE id = ?`, [...params, inquiry.id], connection);

      if (req.body.status && req.body.status !== inquiry.status) {
        await execute(
          // The column is `reason`, not `note` — the insert had never run, so every status
          // change through this endpoint failed with a 500 rather than recording its history.
          `INSERT INTO inquiry_status_history (inquiry_id, from_status, to_status, changed_by_user_id, reason, changed_at)
           VALUES (?, ?, ?, ?, ?, NOW(3))`,
          [inquiry.id, inquiry.status, req.body.status, req.auth.user.id, req.body.note || null],
          connection
        );
      }
      if (req.body.status && req.body.status !== inquiry.status) {
        await syncLeadWithInquiry({ scope: { accountId, organizationId }, inquiryId: inquiry.id, inquiryStatus: req.body.status, userId }, connection);
      }
      if (req.body.note) {
        await execute(
          `INSERT INTO inquiry_notes (inquiry_id, user_id, note, is_internal, created_at)
           VALUES (?, ?, ?, 1, NOW(3))`,
          [inquiry.id, req.auth.user.id, req.body.note],
          connection
        );
      }
    });

    // The company's own systems see status changes made here (webhook, Phase 6).
    await emitLeadEvent("inquiry", inquiry.id, "lead.updated");
    await auditFromRequest(req, {
      action: "inquiry.updated",
      subjectType: "inquiry",
      subjectId: inquiry.id,
      changes: req.body,
    });
    return res.json(detailResponse({ id: inquiry.public_id, updated: true }));
  })
);

router.get(
  "/leads",
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const params = q(req);
    const { accountId, organizationId } = scope(req);
    const result = await engagement.listLeads({
      ...params, accountId, organizationId,
      // Per category: the categories with Leads → View, own leads where All records is not held.
      records: categoryRecordsClause(req.auth.activeMembership, "leads", { rootColumn: `COALESCE(l.root_category_id, IF(l.project_id IS NULL, NULL, ${DEVELOPMENTS_ROOT}))`, own: engagement.agentLeadClause("l", req.auth.agent?.id ?? 0) }),
    });
    return res.json(listResponse(result.data, { page: result.page, pageSize: result.pageSize, total: result.total }));
  })
);

router.get(
  "/messages",
  requirePortal("main:messages:messages:view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const params = q(req);
    const { userId, organizationId } = scope(req);
    const result = await engagement.listConversations({
      userId,
      organizationId,
      filter: params.filter || "all",
      conversationId: params.conversationId || null,
    });
    return res.json(detailResponse(result));
  })
);

router.post(
  "/messages/:conversationId",
  requirePortal("main:messages:messages:reply"),
  writeLimiter,
  validate({ body: z.object({ body: z.string().trim().min(1, "Write a message.").max(5000) }) }),
  asyncHandler(async (req, res) => {
    const { userId } = scope(req);
    const conversation = await queryOne(
      `SELECT c.id, c.public_id FROM conversations c
         JOIN conversation_participants cp ON cp.conversation_id = c.id AND cp.user_id = ?
        WHERE c.public_id = ? LIMIT 1`,
      [userId, req.params.conversationId]
    );
    if (!conversation) throw AppError.notFound("That conversation was not found.");

    const publicId = ulid();
    await withTransaction(async (connection) => {
      // `body_format` is enum('plain','html','markdown'). This wrote 'text', which MySQL rejects,
      // so every reply that got past the request validation failed with a 500.
      await execute(
        `INSERT INTO messages (public_id, conversation_id, sender_user_id, sender_type, body,
                               body_format, status, channel, created_at)
         VALUES (?, ?, ?, 'user', ?, 'plain', 'sent', 'in_app', NOW(3))`,
        [publicId, conversation.id, userId, req.body.body],
        connection
      );
      await execute(
        `UPDATE conversations
            SET last_message_at = NOW(3), last_message_preview = ?, last_message_by_user_id = ?,
                message_count = message_count + 1
          WHERE id = ?`,
        [req.body.body.slice(0, 200), userId, conversation.id],
        connection
      );
      // Everyone except the sender gains an unread.
      await execute(
        "UPDATE conversation_participants SET unread_count = unread_count + 1 WHERE conversation_id = ? AND user_id <> ?",
        [conversation.id, userId],
        connection
      );
      await execute(
        "UPDATE conversation_participants SET unread_count = 0, last_read_at = NOW(3) WHERE conversation_id = ? AND user_id = ?",
        [conversation.id, userId],
        connection
      );
    });
    return res.status(201).json(detailResponse({ id: publicId, sent: true }));
  })
);

router.post(
  "/messages/:conversationId/read",
  requirePortal("main:messages:messages:view"),
  asyncHandler(async (req, res) => {
    const { userId } = scope(req);
    await execute(
      `UPDATE conversation_participants cp
         JOIN conversations c ON c.id = cp.conversation_id
          SET cp.unread_count = 0, cp.last_read_at = NOW(3)
        WHERE c.public_id = ? AND cp.user_id = ?`,
      [req.params.conversationId, userId]
    );
    return res.json(detailResponse({ read: true }));
  })
);

/* -------------------------------------------------------------------------- */
/* Bookings, offers, reviews                                                   */
/* -------------------------------------------------------------------------- */

router.get(
  "/bookings",
  requirePortal("engagement:bookings:bookings:view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const params = q(req);
    const { accountId, organizationId } = scope(req);
    const result = await engagement.listBookings({ accountId, organizationId, ...params, agentId: ownAgentFor(req, "engagement:bookings") });
    return res.json({
      ...listResponse(result.data, { page: result.page, pageSize: result.pageSize, total: result.total }),
      counts: result.counts,
      summary: result.summary,
      view: result.view,
    });
  })
);

router.patch(
  "/bookings/:id",
  requirePortal((req) => `engagement:bookings:bookings:${req.body?.status === "cancelled" ? "delete" : "edit"}`),
  writeLimiter,
  validate({
    body: z.object({
      status: z.enum(["requested", "confirmed", "rescheduled", "completed", "cancelled", "no_show"]).optional(),
      scheduledStart: z.string().max(40).optional(),
      scheduledEnd: z.string().max(40).optional(),
      notes: z.string().trim().max(2000).optional(),
      cancellationReason: z.string().trim().max(500).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const { accountId, organizationId } = scope(req);
    // Without Viewings → All records, only the member's own viewings (as the list shows).
    const ownAgent = ownAgentFor(req, "engagement:bookings");
    const booking = await queryOne(
      `SELECT id, public_id, status, scheduled_start FROM bookings b
        WHERE public_id = ? AND (account_id = ? OR organization_id = ?) AND deleted_at IS NULL
          ${ownAgent != null ? "AND (b.agent_id = ? OR EXISTS (SELECT 1 FROM listings agb WHERE agb.id = b.listing_id AND agb.agent_id = ?))" : ""}`,
      [req.params.id, accountId, organizationId, ...(ownAgent != null ? [ownAgent, ownAgent] : [])]
    );
    if (!booking) throw AppError.notFound("That booking was not found.");

    await withTransaction(async (connection) => {
      const assignments = [];
      const params = [];
      if (req.body.status) {
        assignments.push("status = ?");
        params.push(req.body.status);
        if (req.body.status === "confirmed") assignments.push("confirmed_at = NOW(3)");
        if (req.body.status === "completed") assignments.push("completed_at = NOW(3)");
        if (req.body.status === "cancelled") assignments.push("cancelled_at = NOW(3)");
      }
      if (req.body.scheduledStart) {
        assignments.push("scheduled_start = ?");
        params.push(new Date(req.body.scheduledStart));
      }
      if (req.body.scheduledEnd) {
        assignments.push("scheduled_end = ?");
        params.push(new Date(req.body.scheduledEnd));
      }
      if (req.body.notes !== undefined) {
        assignments.push("internal_notes = ?");
        params.push(req.body.notes);
      }
      if (req.body.cancellationReason) {
        assignments.push("cancellation_reason = ?");
        params.push(req.body.cancellationReason);
      }
      if (!assignments.length) return;
      await execute(`UPDATE bookings SET ${assignments.join(", ")} WHERE id = ?`, [...params, booking.id], connection);
      if (req.body.status && req.body.status !== booking.status) {
        await execute(
          `INSERT INTO booking_status_history (booking_id, from_status, to_status, changed_by_user_id, reason, changed_at)
           VALUES (?, ?, ?, ?, ?, NOW(3))`,
          [booking.id, booking.status, req.body.status, req.auth.user.id, req.body.cancellationReason || null],
          connection
        );
      }
    });

    await emitLeadEvent("booking", booking.id, "lead.updated");
    await publishBookingChange(booking.id, { previousStatus: booking.status, previousStart: booking.scheduled_start });
    await auditFromRequest(req, { action: "booking.updated", subjectType: "booking", subjectId: booking.id, changes: req.body });
    return res.json(detailResponse({ id: booking.public_id, updated: true }));
  })
);

router.get(
  "/offers",
  requirePortal("engagement:offers:offers:view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const params = q(req);
    const { accountId, organizationId } = scope(req);
    const result = await engagement.listOffers({ ...params, accountId, organizationId, agentId: ownAgentFor(req, "engagement:offers") });
    return res.json({
      ...listResponse(result.data, { page: result.page, pageSize: result.pageSize, total: result.total }),
      counts: result.counts,
      summary: result.summary,
      view: result.view,
      listings: [],
    });
  })
);

router.patch(
  "/offers/:id",
  requirePortal("engagement:offers:offers:respond"),
  writeLimiter,
  validate({
    body: z.object({
      status: z.enum(["accepted", "declined", "countered", "withdrawn", "expired"]),
      responseNote: z.string().trim().max(1000).optional(),
      counterAmount: z.coerce.number().min(0).max(1e15).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const { accountId, organizationId } = scope(req);
    const agentId = ownAgentFor(req, "engagement:offers");
    const own = agentId != null ? engagement.agentOfferClause("offers", agentId) : { sql: "1 = 1", params: [] };
    const offer = await queryOne(
      `SELECT id, public_id, status, listing_id, currency_code, amount FROM offers
        WHERE public_id = ? AND (account_id = ? OR organization_id = ?) AND ${own.sql} AND deleted_at IS NULL`,
      [req.params.id, accountId, organizationId, ...own.params]
    );
    if (!offer) throw AppError.notFound("That offer was not found.");
    if (["accepted", "declined", "withdrawn"].includes(offer.status)) {
      throw AppError.conflict("That offer has already been resolved.");
    }

    await withTransaction(async (connection) => {
      await execute(
        `UPDATE offers SET status = ?, responded_at = NOW(3), responded_by_user_id = ?, response_note = ?
          WHERE id = ?`,
        [req.body.status, req.auth.user.id, req.body.responseNote || null, offer.id],
        connection
      );
      await execute(
        `INSERT INTO offer_events (offer_id, event_type, from_status, to_status, actor_user_id, amount, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NOW(3))`,
        [
          offer.id,
          req.body.status,
          offer.status,
          req.body.status,
          req.auth.user.id,
          req.body.counterAmount ?? null,
          req.body.responseNote || null,
        ],
        connection
      );
    });

    await emitLeadEvent("offer", offer.id, "lead.updated");
    await auditFromRequest(req, { action: "offer.responded", subjectType: "offer", subjectId: offer.id, changes: req.body });
    return res.json(detailResponse({ id: offer.public_id, status: req.body.status }));
  })
);

/** Client admins (owner / manager) approve reviews; agents and other roles only read them. */
const canApproveReviews = (req) => ["owner", "manager"].includes(req.auth?.activeMembership?.role);

/** A review this account may act on: its company's (and its agents'), or an individual's own profile. */
async function scopedReview(req, publicId) {
  const { organizationId, agentId } = scope(req);
  if (organizationId) {
    return queryOne(
      "SELECT id, public_id, status, subject_type, subject_id, organization_id FROM reviews WHERE public_id = ? AND organization_id = ? AND deleted_at IS NULL",
      [publicId, organizationId]
    );
  }
  if (agentId) {
    return queryOne(
      "SELECT id, public_id, status, subject_type, subject_id, organization_id FROM reviews WHERE public_id = ? AND subject_type = 'agent' AND subject_id = ? AND deleted_at IS NULL",
      [publicId, agentId]
    );
  }
  return null;
}

router.get(
  "/reviews",
  requirePortal("engagement:reviews:reviews:view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const params = q(req);
    const { organizationId, agentId } = scope(req);
    const result = await engagement.listReviews({ organizationId, agentId, ...params, canApprove: canApproveReviews(req) });
    return res.json({
      ...listResponse(result.data, { page: result.page, pageSize: result.pageSize, total: result.total }),
      counts: result.counts,
      summary: result.summary,
      canApprove: result.canApprove,
    });
  })
);

router.post(
  "/reviews/:id/decision",
  requirePortal((req) => `engagement:reviews:reviews:${req.body?.decision === "reject" ? "reject" : "approve"}`),
  writeLimiter,
  validate({ body: z.object({ decision: z.enum(["approve", "reject"]), note: z.string().trim().max(500).optional() }) }),
  asyncHandler(async (req, res) => {
    if (!canApproveReviews(req)) throw AppError.forbidden("Only your account's owner or a manager can approve reviews.");
    const review = await scopedReview(req, req.params.id);
    if (!review) throw AppError.notFound("That review was not found.");
    if (review.status !== "pending") throw new AppError("This review has already been decided.", { status: 409, code: "REVIEW_DECIDED" });
    const status = req.body.decision === "approve" ? "published" : "rejected";
    await execute(
      `UPDATE reviews SET status = ?, moderation_note = ?, moderated_by_user_id = ?, moderated_at = NOW(3),
              published_at = IF(? = 'published', COALESCE(published_at, NOW(3)), published_at)
        WHERE id = ?`,
      [status, req.body.note || null, req.auth.user.id, status, review.id]
    );
    await refreshCountersForReview(review.id);
    await auditFromRequest(req, { action: `review.${req.body.decision}d_by_client`, subjectType: "review", subjectId: review.id, changes: req.body });
    return res.json(detailResponse({ id: review.public_id, status }));
  })
);

router.post(
  "/reviews/:id/response",
  requirePortal("engagement:reviews:reviews:reply"),
  writeLimiter,
  validate({ body: z.object({ body: z.string().trim().min(1, "Write a response.").max(4000) }) }),
  asyncHandler(async (req, res) => {
    // The same scope the reviews list uses; only a published review can be answered in public.
    const found = await scopedReview(req, req.params.id);
    const review = found?.status === "published" ? found : null;
    if (!review) throw AppError.notFound("That review was not found.");
    await execute(
      `INSERT INTO review_responses (review_id, responder_user_id, body, status, created_at)
       VALUES (?, ?, ?, 'published', NOW(3))
       ON DUPLICATE KEY UPDATE body = VALUES(body), updated_at = NOW(3)`,
      [review.id, req.auth.user.id, req.body.body]
    );
    await auditFromRequest(req, { action: "review.responded", subjectType: "review", subjectId: review.id });
    return res.status(201).json(detailResponse({ id: review.public_id, responded: true }));
  })
);

/* -------------------------------------------------------------------------- */
/* Favourites and saved searches                                               */
/* -------------------------------------------------------------------------- */

router.get(
  "/favourites",
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const params = q(req);
    const result = await engagement.listFavourites({ userId: req.auth.user.id, ...params });
    return res.json({
      ...listResponse(result.data, { page: result.page, pageSize: result.pageSize, total: result.total }),
      countsByCategory: result.countsByCategory,
      locations: result.locations,
    });
  })
);

router.get(
  "/saved-searches",
  asyncHandler(async (req, res) => res.json({ data: await engagement.listSavedSearches({ userId: req.auth.user.id }) }))
);

/* -------------------------------------------------------------------------- */
/* Profile and organization                                                    */
/* -------------------------------------------------------------------------- */

router.get(
  "/profile",
  asyncHandler(async (req, res) => res.json(detailResponse(await profileService.getProfile(req))))
);

router.patch(
  "/profile",
  writeLimiter,
  validate({ body: profileService.profileUpdateSchema }),
  asyncHandler(async (req, res) => {
    const profile = await profileService.updateProfile(req, req.body);
    await auditFromRequest(req, { action: "profile.updated", subjectType: "user", subjectId: req.auth.user.id, changes: req.body });
    return res.json(detailResponse(profile));
  })
);

router.get(
  "/organization",
  asyncHandler(async (req, res) => {
    const organizationId = requireOrganizationId(req);
    return res.json(detailResponse(await organizationService.getOrganization(organizationId)));
  })
);

router.patch(
  "/organization",
  requirePortal("organization:profile:profile:edit"),
  writeLimiter,
  requireAccountCapability("can_manage_organization"),
  validate({ body: organizationService.organizationUpdateSchema }),
  asyncHandler(async (req, res) => {
    const organizationId = requireOrganizationId(req);
    const organization = await organizationService.updateOrganization({ organizationId, payload: req.body, req });
    await auditFromRequest(req, {
      action: "organization.updated",
      subjectType: "organization",
      subjectId: organizationId,
      changes: req.body,
    });
    return res.json(detailResponse(organization));
  })
);

router.get(
  "/organization/agents",
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const organizationId = requireOrganizationId(req);
    const params = q(req);
    const result = await organizationService.listAgents({ organizationId, ...params });
    // Each agent's quality score (70% live listings, 30% profile) and Verified Agent tick.
    const qualities = await agentQualities(result.data.map((agent) => agent.agentId ?? agent.internalId).filter(Boolean));
    const data = result.data.map((agent) => {
      const quality = qualities.get(Number(agent.agentId ?? agent.internalId));
      return quality ? { ...agent, qualityScore: quality.score, qualityTone: quality.band.tone, verified: quality.verified } : agent;
    });
    return res.json(listResponse(data, { page: result.page, pageSize: result.pageSize, total: result.total }));
  })
);

router.post(
  "/organization/agents",
  requirePortal("organization:team:team:create"),
  writeLimiter,
  requireAccountCapability("can_manage_members"),
  validate({ body: organizationService.agentCreateSchema }),
  asyncHandler(async (req, res) => {
    const organizationId = requireOrganizationId(req);
    const agent = await organizationService.createAgent({ organizationId, payload: req.body, req });
    await auditFromRequest(req, { action: "agent.created", subjectType: "agent", subjectId: agent.agentId, subjectLabel: agent.fullName });
    return res.status(201).json(detailResponse(agent));
  })
);

router.patch(
  "/organization/agents/:id",
  requirePortal((req) => `organization:team:team:${req.body?.status !== undefined ? "suspend" : "edit"}`),
  writeLimiter,
  requireAccountCapability("can_manage_members"),
  validate({ body: organizationService.agentUpdateSchema }),
  asyncHandler(async (req, res) => {
    const organizationId = requireOrganizationId(req);
    const agent = await organizationService.updateAgent({ organizationId, agentPublicId: req.params.id, payload: req.body, req });
    await auditFromRequest(req, { action: "agent.updated", subjectType: "agent", subjectId: agent.agentId, changes: req.body });
    return res.json(detailResponse(agent));
  })
);

router.get(
  "/organization/invitations",
  requirePortal("organization:team:team:view"),
  requireAccountCapability("can_manage_members"),
  asyncHandler(async (req, res) => res.json(listResponse(await teamInvitations.listInvitations(requireOrganizationId(req)))))
);

router.post(
  "/organization/invitations",
  requirePortal("organization:team:invitations:create"),
  writeLimiter,
  requireAccountCapability("can_manage_members"),
  validate({ body: teamInvitations.invitationCreateSchema }),
  asyncHandler(async (req, res) => {
    const organizationId = requireOrganizationId(req);
    const invitation = await teamInvitations.createInvitation({ organizationId, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "team.invited", subjectType: "organization", subjectId: organizationId, subjectLabel: req.body.email, changes: { role: req.body.role } });
    return res.status(201).json(detailResponse(invitation));
  })
);

router.post(
  "/organization/invitations/:id/resend",
  requirePortal("organization:team:invitations:create"),
  writeLimiter,
  requireAccountCapability("can_manage_members"),
  asyncHandler(async (req, res) => {
    const invitation = await teamInvitations.resendInvitation({ organizationId: requireOrganizationId(req), publicId: req.params.id, userId: req.auth.user.id });
    return res.json(detailResponse(invitation));
  })
);

router.delete(
  "/organization/invitations/:id",
  requirePortal("organization:team:invitations:delete"),
  writeLimiter,
  requireAccountCapability("can_manage_members"),
  asyncHandler(async (req, res) => {
    const organizationId = requireOrganizationId(req);
    const result = await teamInvitations.revokeInvitation({ organizationId, publicId: req.params.id });
    await auditFromRequest(req, { action: "team.invitation_revoked", subjectType: "organization", subjectId: organizationId, subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

/* -------------------------------------------------------------------------- */
/* Category access                                                             */
/* -------------------------------------------------------------------------- */

router.get(
  "/categories",
  asyncHandler(async (req, res) => {
    const organizationId = req.auth.activeMembership?.organization_id ?? null;
    return res.json({ data: await organizationService.categoryAccess(organizationId) });
  })
);

router.post(
  "/category-requests",
  requirePortal("organization:categories:categories:request"),
  writeLimiter,
  validate({ body: z.object({ categoryId: z.string().trim().min(1).max(40), note: z.string().trim().max(1000).optional() }) }),
  asyncHandler(async (req, res) => {
    const organizationId = requireOrganizationId(req);
    const request = await organizationService.requestCategoryAccess({
      organizationId,
      categoryId: req.body.categoryId,
      note: req.body.note,
      userId: req.auth.user.id,
    });
    await auditFromRequest(req, {
      action: "category_access.requested",
      subjectType: "organization",
      subjectId: organizationId,
      metadata: { categoryId: req.body.categoryId },
    });
    return res.status(201).json(detailResponse(request));
  })
);

router.get(
  "/category-requests",
  requirePortal("organization:categories:categories:view"),
  asyncHandler(async (req, res) => {
    const organizationId = req.auth.activeMembership?.organization_id ?? null;
    const rows = await organizationService.categoryAccess(organizationId);
    return res.json({ data: rows.filter((row) => row.status !== "active") });
  })
);

/* -------------------------------------------------------------------------- */
/* Access requests, integrations                                               */
/* -------------------------------------------------------------------------- */

router.get(
  "/access-requests",
  asyncHandler(async (req, res) => {
    const organizationId = req.auth.activeMembership?.organization_id ?? null;
    if (!organizationId) return res.json({ data: [] });
    const rows = await query(
      `SELECT ar.public_id, ar.requested_role, ar.status, ar.message, ar.created_at,
              ar.reviewed_at, ar.response_note, u.display_name, u.email, u.avatar_url
         FROM access_requests ar JOIN users u ON u.id = ar.user_id
        WHERE ar.organization_id = ?
        ORDER BY ar.created_at DESC LIMIT 100`,
      [organizationId]
    );
    return res.json({
      data: rows.map((row) => ({
        id: row.public_id,
        requestedRole: row.requested_role,
        status: row.status,
        message: row.message,
        responseNote: row.response_note,
        requestedAt: row.created_at,
        reviewedAt: row.reviewed_at,
        user: { name: row.display_name, email: row.email, avatar: row.avatar_url },
      })),
    });
  })
);

router.patch(
  "/access-requests/:id",
  requirePortal("organization:team:team:edit"),
  writeLimiter,
  requireAccountCapability("can_manage_members"),
  validate({ body: z.object({ status: z.enum(["approved", "rejected", "cancelled"]), note: z.string().trim().max(500).optional() }) }),
  asyncHandler(async (req, res) => {
    const organizationId = requireOrganizationId(req);
    const result = await organizationService.reviewAccessRequest({
      organizationId,
      publicId: req.params.id,
      status: req.body.status,
      note: req.body.note,
      reviewerId: req.auth.user.id,
    });
    await auditFromRequest(req, {
      action: "access_request.reviewed",
      subjectType: "access_request",
      subjectId: result.id,
      changes: req.body,
    });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/integrations",
  requirePortal("organization:integrations:integrations:view"),
  requireAccountCapability("can_view_integrations"),
  asyncHandler(async (req, res) => {
    const rows = await query(
      `SELECT ac.public_id, ac.name, ac.client_id, ac.secret_hint, ac.status, ac.scopes, ac.allowed_ips,
              ac.last_used_at, ac.created_at, ac.rate_limit_per_minute
         FROM api_clients ac WHERE ac.account_id = ? ORDER BY ac.created_at DESC`,
      [requireAccountId(req)]
    );
    const json = (value) => (typeof value === "string" ? JSON.parse(value || "[]") : value || []);
    return res.json({
      data: rows.map((row) => ({
        id: row.public_id,
        name: row.name,
        // The public half of the key; the partner sends it with the secret.
        clientId: row.client_id,
        secretHint: row.secret_hint ? `••••${row.secret_hint}` : null,
        status: row.status,
        scopes: json(row.scopes),
        allowedIps: json(row.allowed_ips),
        rateLimitPerMinute: row.rate_limit_per_minute,
        lastUsedAt: row.last_used_at,
        createdAt: row.created_at,
        // The secret is shown once at creation and never again.
        secret: null,
      })),
    });
  })
);

router.post(
  "/integrations/credentials",
  requirePortal("organization:integrations:api-keys:create"),
  writeLimiter,
  requireAccountCapability("can_view_integrations"),
  validate({
    body: z.object({
      name: z.string().trim().min(1).max(120),
      scopes: z.array(z.enum(API_SCOPES)).min(1, "Choose at least one scope.").max(API_SCOPES.length).optional(),
      allowedIps: z.array(z.string().trim().max(64)).max(20).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const accountId = requireAccountId(req);
    await addons.assertAddonActive(accountId, "integrations");
    const created = await organizationService.createApiClient({
      accountId,
      organizationId: req.auth.activeMembership?.organization_id ?? null,
      name: req.body.name,
      scopes: [...new Set(req.body.scopes || ["listings:read"])],
      allowedIps: req.body.allowedIps || [],
      userId: req.auth.user.id,
    });
    await auditFromRequest(req, {
      action: "api_client.created",
      subjectType: "api_client",
      subjectId: created.id,
      metadata: { scopes: created.scopes, allowedIps: created.allowedIps },
    });
    return res.status(201).json(detailResponse(created));
  })
);

router.patch(
  "/integrations/credentials/:id",
  requirePortal("organization:integrations:api-keys:edit"),
  writeLimiter,
  requireAccountCapability("can_view_integrations"),
  validate({
    body: z
      .object({
        name: z.string().trim().min(1).max(120).optional(),
        allowedIps: z.array(z.string().trim().max(64)).max(20).optional(),
      })
      .refine((body) => body.name !== undefined || body.allowedIps !== undefined, { message: "Nothing to change." }),
  }),
  asyncHandler(async (req, res) => {
    await organizationService.updateApiClient({ accountId: requireAccountId(req), publicId: req.params.id, ...req.body });
    await auditFromRequest(req, { action: "api_client.updated", subjectType: "api_client", metadata: { id: req.params.id }, changes: req.body });
    return res.json(detailResponse({ updated: true }));
  })
);

/* Listing imports pushed through this company's API keys, with the result for every listing. */

// One value, or several comma-separated from the imports table's header filters.
const oneOrMore = (allowed) =>
  z.string().trim().max(200).refine((value) => value.split(",").every((part) => allowed.includes(part.trim())), "Unknown value.");
const importListQuery = z
  .object({
    page: z.coerce.number().int().min(1).max(10_000).optional(),
    pageSize: z.coerce.number().int().min(1).max(100).optional(),
    status: oneOrMore(["queued", "running", "completed", "partial", "failed"]).optional(),
    type: oneOrMore(["single", "bulk", "file"]).optional(),
  })
  // Header filter keys; the imports repository reads only those its filter spec names.
  .catchall(z.string().trim().max(400));

router.get(
  "/integrations/imports",
  requirePortal("organization:integrations:integrations:view"),
  requireAccountCapability("can_view_integrations"),
  validate({ query: importListQuery }),
  asyncHandler(async (req, res) => {
    // A company's runs by organization; an individual's by account.
    const organizationId = req.auth?.activeMembership?.organization_id ?? null;
    const { page = 1, pageSize = 20, status, type, ...columnFilters } = q(req);
    const result = await importsRepo.listImports({
      organizationId,
      accountId: organizationId ? null : requireAccountId(req),
      status,
      type,
      page,
      pageSize,
      columnFilters,
    });
    return res.json(listResponse(result.rows, { page, pageSize, total: result.total }));
  })
);

async function ownImport(req) {
  const organizationId = req.auth?.activeMembership?.organization_id ?? null;
  const row = await importsRepo.getImportRow(req.params.importId, organizationId ? { organizationId } : { accountId: requireAccountId(req) });
  if (!row) throw AppError.notFound("That import was not found.");
  return row;
}

router.get(
  "/integrations/imports/:importId",
  requirePortal("organization:integrations:integrations:view"),
  requireAccountCapability("can_view_integrations"),
  asyncHandler(async (req, res) => res.json(detailResponse(importsRepo.serializeImport(await ownImport(req)))))
);

router.get(
  "/integrations/imports/:importId/items",
  requirePortal("organization:integrations:integrations:view"),
  requireAccountCapability("can_view_integrations"),
  validate({
    query: z.object({
      page: z.coerce.number().int().min(1).max(10_000).optional(),
      pageSize: z.coerce.number().int().min(1).max(100).optional(),
      status: oneOrMore(["failed", "warning", "succeeded", "queued"]).optional(),
      search: z.string().trim().max(191).optional(),
    }).catchall(z.string().trim().max(400)),
  }),
  asyncHandler(async (req, res) => {
    const row = await ownImport(req);
    const { page = 1, pageSize = 50, status, search, ...columnFilters } = q(req);
    const result = await importsRepo.listImportItems(row.id, { status, search, page, pageSize, columnFilters });
    return res.json(listResponse(result.rows, { page, pageSize, total: result.total }));
  })
);

/** Where one of this company's listings came from: portal, or which API key and server. */
router.get(
  "/listings/:id/source",
  asyncHandler(async (req, res) => {
    const listing = await assertListingAccess(req, req.params.id, "view");
    const source = await importsRepo.listingSource(listing.public_id, { organizationId: listing.organization_id ?? null });
    if (!source) throw AppError.notFound("That listing was not found.");
    return res.json(detailResponse(source));
  })
);

router.delete(
  "/integrations/credentials/:id",
  requirePortal("organization:integrations:api-keys:delete"),
  writeLimiter,
  requireAccountCapability("can_view_integrations"),
  asyncHandler(async (req, res) => {
    await organizationService.revokeApiClient({ accountId: requireAccountId(req), publicId: req.params.id });
    await auditFromRequest(req, { action: "api_client.revoked", subjectType: "api_client", metadata: { id: req.params.id } });
    return res.json(detailResponse({ revoked: true }));
  })
);

/* -------------------------------------------------------------------------- */
/* Finance                                                                     */
/* -------------------------------------------------------------------------- */

router.get(
  "/payments",
  requirePortal("finance:payments:payments:view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const params = q(req);
    const result = await engagement.listPayments({ accountId: requireAccountId(req), ...params });
    return res.json({
      ...listResponse(result.data, { page: result.page, pageSize: result.pageSize, total: result.total }),
      exportRows: result.exportRows,
      summary: result.summary,
    });
  })
);

router.get(
  "/billing",
  requirePortal("finance:billing:billing:view"),
  requireAccountCapability("can_manage_billing"),
  asyncHandler(async (req, res) => {
    const params = q(req) || {};
    const accountId = requireAccountId(req);
    const [billing, accountAddons, access] = await Promise.all([
      engagement.accountBilling({ accountId, ...params }),
      addons.listAccountAddons(accountId),
      accountPackage(accountId),
    ]);
    // Only the packages made for this kind of account (individual, or company and developer).
    const audiences = packageAudiences(req.auth.activeMembership?.account_type_code);
    const plans = (billing.plans || []).filter((plan) => !plan.audience || audiences.includes(plan.audience));
    return res.json(detailResponse({ ...billing, plans, addons: accountAddons, access }));
  })
);

/** "Later" on the first-login package screen: it is not shown again on its own (0084). */
router.post(
  "/billing/package-prompt/dismiss",
  writeLimiter,
  asyncHandler(async (req, res) => res.json(detailResponse(await dismissPackagePrompt(requireAccountId(req)))))
);

router.patch(
  "/billing/plan",
  requirePortal("finance:billing:billing:plan"),
  writeLimiter,
  requireAccountCapability("can_manage_billing"),
  validate({ body: z.object({ packageId: z.string().trim().min(1) }) }),
  asyncHandler(async (req, res) => {
    // Self-service equivalent of the admin's "Change Package": same write path
    // (`assignPlanToAccount`), just triggered by the account owner instead of
    // an operator. No payment provider is connected, so this deliberately
    // never claims a charge was raised — see the shared function's own note.
    const accountId = requireAccountId(req);
    const audiences = packageAudiences(req.auth.activeMembership?.account_type_code);
    const plan = await queryOne("SELECT audience FROM plans WHERE public_id = ?", [req.body.packageId]);
    if (plan && !audiences.includes(plan.audience)) {
      throw AppError.validation("Some information is invalid.", { packageId: "That package is not for this kind of account." });
    }
    const result = await assignPlanToAccount({ accountId, packageId: req.body.packageId, publicOnly: true });
    await auditFromRequest(req, { action: "account.package_changed", subjectType: "account", subjectLabel: String(accountId), changes: { packageId: result.packageId } });
    return res.json(detailResponse(result));
  })
);

/** The plan's add-ons: what it offers, at what price, and what this account has switched on. */
router.get(
  "/billing/addons",
  requirePortal("finance:billing:billing:view"),
  requireAccountCapability("can_manage_billing"),
  asyncHandler(async (req, res) => res.json({ data: await addons.listAccountAddons(requireAccountId(req)) }))
);

router.post(
  "/billing/addons/:code",
  requirePortal("finance:billing:billing:addons"),
  writeLimiter,
  requireAccountCapability("can_manage_billing"),
  validate({ params: z.object({ code: z.enum(addons.ADDON_CODES) }) }),
  asyncHandler(async (req, res) => {
    const accountId = requireAccountId(req);
    const result = await addons.enableAddon({ accountId, code: req.params.code, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "account.addon_enabled", subjectType: "account", subjectLabel: String(accountId), metadata: { addon: req.params.code } });
    return res.json({ data: result });
  })
);

router.delete(
  "/billing/addons/:code",
  requirePortal("finance:billing:billing:addons"),
  writeLimiter,
  requireAccountCapability("can_manage_billing"),
  validate({ params: z.object({ code: z.enum(addons.ADDON_CODES) }) }),
  asyncHandler(async (req, res) => {
    const accountId = requireAccountId(req);
    const result = await addons.disableAddon({ accountId, code: req.params.code });
    await auditFromRequest(req, { action: "account.addon_disabled", subjectType: "account", subjectLabel: String(accountId), metadata: { addon: req.params.code } });
    return res.json({ data: result });
  })
);

router.post(
  "/billing/invoices/:id/checkout",
  requirePortal("finance:billing:billing:pay"),
  writeLimiter,
  requireAccountCapability("can_manage_billing"),
  asyncHandler(async (req, res) => {
    const accountId = requireAccountId(req);
    const invoiceRow = await queryOne("SELECT id FROM invoices WHERE public_id = ? AND account_id = ?", [req.params.id, accountId]);
    if (!invoiceRow) throw AppError.notFound("That invoice was not found.");
    const result = await createInvoiceCheckout({
      invoiceId: invoiceRow.id,
      accountId,
      userId: req.auth.user.id,
      successUrl: `${env.FRONTEND_URL}/portal/billing?paid=1`,
      cancelUrl: `${env.FRONTEND_URL}/portal/billing`,
    });
    if (result.paid) {
      await auditFromRequest(req, { action: "invoice.paid", subjectType: "invoice", subjectLabel: req.params.id });
    }
    return res.json(detailResponse(result));
  })
);

router.get(
  "/payouts",
  requirePortal("finance:payouts:payouts:view"),
  requireAccountCapability("can_manage_billing"),
  asyncHandler(async (req, res) => {
    const params = q(req) || {};
    return res.json(detailResponse(await engagement.accountPayouts({ accountId: requireAccountId(req), ...params })));
  })
);

/* -------------------------------------------------------------------------- */
/* Account settings                                                            */
/* -------------------------------------------------------------------------- */

router.get(
  "/settings/account",
  asyncHandler(async (req, res) => res.json(detailResponse(await settingsService.getAccountSettings(req.auth.user.id))))
);

router.patch(
  "/settings/account",
  writeLimiter,
  validate({ body: settingsService.accountSettingsSchema }),
  asyncHandler(async (req, res) => {
    const settings = await settingsService.updateAccountSettings(req.auth.user.id, req.body);
    await auditFromRequest(req, {
      action: "settings.account_updated",
      subjectType: "user",
      subjectId: req.auth.user.id,
      changes: req.body,
    });
    return res.json(detailResponse(settings));
  })
);

router.get(
  "/settings/notifications",
  asyncHandler(async (req, res) =>
    res.json(detailResponse(await settingsService.getNotificationSettings(req.auth.user.id)))
  )
);

router.patch(
  "/settings/notifications",
  writeLimiter,
  validate({ body: settingsService.notificationSettingsSchema }),
  asyncHandler(async (req, res) => {
    const settings = await settingsService.updateNotificationSettings(req.auth.user.id, req.body);
    await auditFromRequest(req, {
      action: "settings.notifications_updated",
      subjectType: "user",
      subjectId: req.auth.user.id,
    });
    return res.json(detailResponse(settings));
  })
);

router.get(
  "/settings/privacy",
  asyncHandler(async (req, res) => res.json(detailResponse(await settingsService.getPrivacySettings(req.auth.user.id))))
);

router.patch(
  "/settings/privacy",
  writeLimiter,
  validate({ body: settingsService.consentSchema }),
  asyncHandler(async (req, res) => {
    const settings = await settingsService.updateConsents({
      userId: req.auth.user.id,
      payload: req.body,
      ip: req.ip,
    });
    await auditFromRequest(req, {
      action: "consent.updated",
      subjectType: "user",
      subjectId: req.auth.user.id,
      changes: req.body.consents,
    });
    return res.json(detailResponse(settings));
  })
);

router.post(
  "/settings/privacy/requests",
  writeLimiter,
  validate({ body: settingsService.dataRequestSchema }),
  asyncHandler(async (req, res) => {
    const request = await settingsService.createDataRequest({ userId: req.auth.user.id, payload: req.body });
    await auditFromRequest(req, {
      action: "data_subject_request.created",
      subjectType: "user",
      subjectId: req.auth.user.id,
      metadata: { requestType: req.body.requestType },
    });
    return res.status(201).json(detailResponse(request));
  })
);

/** Sign out of every other device. */
router.post(
  "/settings/account/sign-out-everywhere",
  writeLimiter,
  asyncHandler(async (req, res) => {
    const { revokeAllSessions } = await import("../auth/sessions.js");
    await revokeAllSessions(req.auth.user.id);
    await auditFromRequest(req, { action: "auth.logout_all", subjectType: "user", subjectId: req.auth.user.id });
    return res.json(detailResponse({ signedOut: true }));
  })
);

/* -------------------------------------------------------------------------- */
/* Developments                                                                */
/* -------------------------------------------------------------------------- */

/**
 * A developer's own developments.
 *
 * A development is a `projects` row owned by the caller's organization. The portal may
 * create one, edit it and submit it for review — never publish it: publication,
 * rejection and the reason stay with LivFinder moderators (admin
 * `PATCH /developments/:id`), exactly as with listings. Everything is scoped to the
 * caller's organization, and another organization's development answers 404, never 403,
 * so its existence is not confirmed. Before this there was no portal endpoint at all and
 * the portal's Developments form could only preview.
 */
// No `developerId`: the brand comes from the organization (defaultDeveloperBrand), not the client.
const PORTAL_DEVELOPMENT_KEYS = [
  "name", "tagline", "description", "highlights", "projectType", "ownershipType",
  "status", "launchStatus", "launchDate", "constructionStartDate", "handoverDate", "completionPercentage",
  "totalUnits", "availableUnits", "buildingCount", "minPrice", "maxPrice", "currencyCode",
  "countryId", "stateId", "cityId", "communityId", "subCommunityId", "address", "latitude", "longitude",
  "coverImageUrl", "brochureUrl", "videoUrl", "amenities", "unitTypes", "paymentPlans", "paymentPlan",
  "gallery", "masterplan", "video", "brochure", "floorPlans", "documents",
];
// Moderation, visibility, featuring and SEO are LivFinder's, so they are not in the pick.
const portalDevelopmentSchema = developmentSchema
  .pick(Object.fromEntries(PORTAL_DEVELOPMENT_KEYS.map((key) => [key, true])))
  .extend({ submit: z.boolean().optional() });

const PORTAL_DEVELOPMENT_SELECT = `
  SELECT p.id, p.public_id, p.name, p.slug, p.tagline, p.description, p.project_type,
         p.status AS lifecycle_status, p.moderation_status, p.rejection_reason, p.is_publicly_visible,
         p.published_at, p.canonical_path, p.cover_image_url, p.min_price, p.max_price, p.currency_code,
         p.total_units, p.available_units, p.handover_date, p.created_at, p.updated_at,
         b.name AS developer_name,
         co.name AS country_name, ct.name AS city_name, cm.name AS community_name,
         (SELECT COUNT(*) FROM inquiries i WHERE i.project_id = p.id AND i.deleted_at IS NULL) AS inquiry_count
    FROM projects p
    LEFT JOIN brands b ON b.id = p.developer_brand_id
    LEFT JOIN locations co ON co.id = p.country_id
    LEFT JOIN locations ct ON ct.id = p.city_id
    LEFT JOIN locations cm ON cm.id = p.community_id`;

// The portal's listing vocabulary, so the shared list and detail screens read developments:
// `rawStatus` is what the status badge keys on, `status` is the tab the record sits under.
const RAW_STATUS_BY_MODERATION = {
  draft: "draft", pending: "pending_review", published: "active", rejected: "rejected", archived: "archived",
};
const TAB_BY_MODERATION = { draft: "draft", pending: "pending", published: "active", rejected: "rejected", archived: "archived" };
const LABEL_BY_MODERATION = { draft: "Draft", pending: "Pending", published: "Active", rejected: "Rejected", archived: "Archived" };
// A development is never sold/rented or expired, so those two tabs are simply empty.
const MODERATION_BY_TAB = { active: "published", pending: "pending", draft: "draft", rejected: "rejected", archived: "archived" };
const DEVELOPMENT_SORTS = {
  newest: "p.created_at DESC",
  oldest: "p.created_at ASC",
  priceDesc: "p.min_price DESC",
  priceAsc: "p.min_price ASC",
  inquiries: "inquiry_count DESC",
  updated: "p.updated_at DESC",
  views: "p.created_at DESC",
};
const iso = (value) => (value ? new Date(value).toISOString() : null);
const amount = (value) => (value === null || value === undefined ? null : Number(value));

function serializePortalDevelopment(row) {
  const published = row.moderation_status === "published" && Number(row.is_publicly_visible) === 1;
  const moderation = row.moderation_status;
  const cover = row.cover_image_url ? { url: row.cover_image_url, alt: row.name } : null;
  return {
    id: row.public_id,
    reference: row.slug,
    title: row.name,
    name: row.name,
    tagline: row.tagline,
    subtitle: row.tagline,
    description: row.description || "",
    category: "realEstateDevelopment",
    listingType: "real-estate-developments",
    purpose: "sale",
    projectType: row.project_type,
    developmentStatus: row.lifecycle_status,
    developerName: row.developer_name || null,
    // The list's "Owner / agent" column: a development is marketed under its developer.
    agentName: row.developer_name || null,
    rawStatus: RAW_STATUS_BY_MODERATION[moderation] || moderation,
    status: TAB_BY_MODERATION[moderation] || moderation,
    statusLabel: LABEL_BY_MODERATION[moderation] || moderation,
    moderationStatus: moderation,
    // Only while rejected: a reason belongs to one rejection (same rule as listings).
    rejectionReason: moderation === "rejected" ? row.rejection_reason || null : null,
    // `formatted` is what the shared detail screen prints as "Price"; without it a development
    // read "Price: Not provided" beside its own minimum price.
    price: row.min_price !== null
      ? {
          amount: amount(row.min_price),
          currency: row.currency_code || "AED",
          formatted: portalRepo.formatMoney({ amount: amount(row.min_price), currency: row.currency_code || "AED" }),
        }
      : null,
    priceMin: amount(row.min_price),
    priceMax: amount(row.max_price),
    priceRange: { min: amount(row.min_price), max: amount(row.max_price), currency: row.currency_code || null },
    totalUnits: amount(row.total_units),
    availableUnits: amount(row.available_units),
    handoverDate: row.handover_date ? iso(row.handover_date).slice(0, 10) : null,
    locationLabel: [row.community_name, row.city_name, row.country_name].filter(Boolean).join(", ") || null,
    image: cover ? { src: cover.url, alt: cover.alt } : null,
    coverImage: cover,
    gallery: cover ? [{ id: "cover", url: cover.url, alt: cover.alt, isCover: true }] : [],
    features: [],
    specs: [],
    metrics: { views: null, inquiries: Number(row.inquiry_count || 0) },
    inquiryCount: Number(row.inquiry_count || 0),
    viewCount: null,
    favouriteCount: null,
    publicUrl: published ? row.canonical_path : null,
    canonicalUrl: published ? row.canonical_path : null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    publishedAt: iso(row.published_at),
    expiresAt: null,
  };
}

async function ownDevelopment(req, identifier) {
  const organizationId = requireOrganizationId(req);
  const row = await queryOne(
    `${PORTAL_DEVELOPMENT_SELECT}
      WHERE (p.public_id = ? OR p.slug = ?) AND p.organization_id = ? AND p.deleted_at IS NULL
      LIMIT 1`,
    [String(identifier), String(identifier), organizationId]
  );
  if (!row) throw AppError.notFound("That development was not found.");
  return row;
}

/**
 * The whole record, for the detail and edit screens: units, payment plans, amenities, gallery
 * and the location ids the form's picker needs — read through the admin reader so there is one
 * definition of a development, then shaped into the portal's listing-detail vocabulary.
 */
async function portalDevelopmentDetail(row) {
  const base = serializePortalDevelopment(row);
  const full = await getAdminDevelopment(row.public_id);
  if (!full) return base;
  const location = full.location || {};
  const gallery = full.media?.gallery || [];
  const hasPrimary = gallery.some((item) => item.primary);
  const tier = (key) => location[key] || "";
  return {
    ...base,
    description: full.description?.body || base.description,
    developerId: full.developer?.id || null,
    developerName: full.developer?.name || base.developerName,
    launchDate: full.launch?.launchDate || null,
    completionPercentage: full.construction?.completionPercentage ?? null,
    currency: row.currency_code || "AED",
    locationIds: {
      country: tier("countryId"),
      state: tier("stateId"),
      city: tier("cityId"),
      community: tier("communityId"),
      subCommunity: tier("subCommunityId"),
    },
    locationNames: {
      country: tier("country"),
      state: tier("state"),
      city: tier("city"),
      community: tier("community"),
      subCommunity: tier("subCommunity"),
    },
    address: location.address || "",
    latitude: location.latitude ?? null,
    longitude: location.longitude ?? null,
    amenities: full.amenities || [],
    features: (full.amenities || []).map((label) => ({ name: label, slug: label })),
    // Real gallery attachments when there are any; a seeded project may have only a cover URL.
    gallery: gallery.length
      ? gallery.map((item, index) => ({
          id: item.id,
          url: item.url,
          alt: item.label || row.name,
          isCover: hasPrimary ? Boolean(item.primary) : index === 0,
        }))
      : base.gallery,
    unitTypes: full.unitTypes || [],
    paymentPlans: full.paymentPlans || [],
    // Floor plans, brochure, documents, video and tours — listed on the Media tab and in the form.
    documents: await developmentAttachments(row.id),
  };
}

/**
 * Media a developer may attach: files this account uploaded, or files already on this very
 * development (a seeded or admin-added image survives an edit). Anything else — another
 * account's upload, addressed by a guessed or leaked id — is refused.
 */
const DEVELOPMENT_MEDIA_ROLES = ["gallery", "masterplan", "video", "brochure", "floorPlans", "documents"];
async function assertOwnDevelopmentMedia(req, payload, projectId = null) {
  const ids = [
    ...new Set(
      DEVELOPMENT_MEDIA_ROLES.flatMap((role) => (payload[role] || []).map((entry) => entry?.mediaAssetId).filter(Boolean))
    ),
  ];
  if (!ids.length) return;
  const accountId = requireAccountId(req);
  const rows = await query(
    `SELECT a.public_id FROM media_assets a
      WHERE a.public_id IN (${ids.map(() => "?").join(", ")}) AND a.deleted_at IS NULL
        AND (a.account_id = ?
             OR EXISTS (SELECT 1 FROM media_attachments ma
                         WHERE ma.media_asset_id = a.id AND ma.attachable_type = 'project' AND ma.attachable_id = ?))`,
    [...ids, accountId, projectId ?? 0]
  );
  const allowed = new Set(rows.map((row) => row.public_id));
  if (ids.some((id) => !allowed.has(id))) {
    throw AppError.validation("Some information is invalid.", {
      mediaAssetId: "Only files uploaded by this account can be attached to its development.",
    });
  }
}

/**
 * The developer brand a new development is filed under: the one this organization already
 * markets its projects under. A client does not pick a brand — naming another developer's brand
 * would misattribute the project — and LivFinder can change it during review.
 */
async function defaultDeveloperBrand(organizationId) {
  const row = await queryOne(
    `SELECT b.public_id
       FROM projects p
       JOIN brands b ON b.id = p.developer_brand_id AND b.deleted_at IS NULL
      WHERE p.organization_id = ? AND p.deleted_at IS NULL
      GROUP BY b.id, b.public_id
      ORDER BY COUNT(*) DESC, b.id ASC
      LIMIT 1`,
    [organizationId]
  );
  return row?.public_id || null;
}

router.get(
  "/developments",
  requirePortal("real-estate-developments:listings:listings:view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const organizationId = requireOrganizationId(req);
    const { status = "all", search, sort, page, pageSize, ...columnFilters } = q(req);
    const conditions = ["p.organization_id = ?", "p.deleted_at IS NULL"];
    const params = [organizationId];
    if (status && status !== "all") {
      // The portal's tab names, or a moderation status named directly.
      const moderation =
        MODERATION_BY_TAB[status] ?? (Object.values(MODERATION_BY_TAB).includes(status) ? status : null);
      if (moderation) {
        conditions.push("p.moderation_status = ?");
        params.push(moderation);
      } else {
        conditions.push("1 = 0");
      }
    }
    const term = String(search || "").trim();
    if (term) {
      conditions.push("(p.name LIKE ? OR p.slug LIKE ?)");
      params.push(`%${term}%`, `%${term}%`);
    }
    // The developments table shares the listings table's header filters.
    applyColumnFilters([
      { type: "text", key: "title", columns: ["p.name", "p.slug", "p.public_id"] },
      { type: "in", key: "statusIn", column: "p.moderation_status", map: (value) => MODERATION_BY_TAB[value] ?? (Object.values(MODERATION_BY_TAB).includes(value) ? value : null) },
      { type: "range", keys: ["priceMin", "priceMax"], column: "p.min_price", decimal: true },
      locationAtAnyTier("locationId", "p"),
      { type: "range", keys: ["inquiriesMin", "inquiriesMax"], column: "(SELECT COUNT(*) FROM inquiries fi WHERE fi.project_id = p.id)" },
      { type: "date", keys: ["updatedFrom", "updatedTo"], column: "p.updated_at" },
    ], columnFilters, conditions, params);
    const where = conditions.join(" AND ");
    const size = Math.min(Math.max(Number(pageSize) || 12, 1), 100);
    const current = Math.max(Number(page) || 1, 1);

    const [rows, totalRow, countRows] = await Promise.all([
      query(
        `${PORTAL_DEVELOPMENT_SELECT}
          WHERE ${where}
          ORDER BY ${DEVELOPMENT_SORTS[sort] || DEVELOPMENT_SORTS.newest}, p.id DESC
          LIMIT ${size} OFFSET ${(current - 1) * size}`,
        params
      ),
      queryOne(`SELECT COUNT(*) AS total FROM projects p WHERE ${where}`, params),
      query(
        "SELECT moderation_status, COUNT(*) AS n FROM projects WHERE organization_id = ? AND deleted_at IS NULL GROUP BY moderation_status",
        [organizationId]
      ),
    ]);
    const byModeration = Object.fromEntries(countRows.map((row) => [row.moderation_status, Number(row.n)]));
    const counts = {
      all: Object.values(byModeration).reduce((sum, value) => sum + value, 0),
      ...Object.fromEntries(Object.entries(MODERATION_BY_TAB).map(([tab, moderation]) => [tab, byModeration[moderation] || 0])),
      soldOrRented: 0,
      expired: 0,
    };
    return res.json({
      ...listResponse(rows.map(serializePortalDevelopment), {
        page: current,
        pageSize: size,
        total: Number(totalRow?.total || 0),
      }),
      counts,
    });
  })
);

router.get(
  "/developments/:id",
  requirePortal("real-estate-developments:listings:listings:view"),
  asyncHandler(async (req, res) => {
    const row = await ownDevelopment(req, req.params.id);
    // A developer's changes to a published development waiting for approval (0061).
    return res.json(detailResponse({ ...(await portalDevelopmentDetail(row)), pendingChanges: await openProjectRevisionSummary(row.id) }));
  })
);

router.post(
  "/developments",
  requirePortal("real-estate-developments:listings:listings:create"),
  writeLimiter,
  requireAccountCapability("can_manage_listings"),
  validate({ body: portalDevelopmentSchema }),
  asyncHandler(async (req, res) => {
    const organizationId = requireOrganizationId(req);
    // Only a developer approved for the category may submit one (0051 backfilled the grants).
    await organizationService.assertCategoryAccess({ organizationId, category: "real-estate-developments" });
    const { submit, ...payload } = req.body;
    if (submit && !holdsPortal(req, "real-estate-developments:listings:status:submit")) {
      throw AppError.forbidden("Your role does not allow submitting developments for review.");
    }
    await assertOwnDevelopmentMedia(req, payload);
    const developerId = await defaultDeveloperBrand(organizationId);

    const created = await upsertDevelopment({
      identifier: null,
      payload: { ...payload, ...(developerId ? { developerId } : {}), acceptsInquiries: true },
      userId: req.auth.user.id,
    });
    await execute(
      `UPDATE projects
          SET organization_id = ?, moderation_status = ?, is_publicly_visible = 0, rejection_reason = NULL, updated_at = NOW(3)
        WHERE public_id = ?`,
      [organizationId, submit ? "pending" : "draft", created.id]
    );
    const row = await ownDevelopment(req, created.id);
    await callProcedure("sp_refresh_project_search", [row.id]);

    await auditFromRequest(req, {
      action: submit ? "development.submitted" : "development.created",
      subjectType: "project",
      subjectId: row.id,
      subjectLabel: row.name,
      metadata: { moderationStatus: row.moderation_status },
    });
    return res.status(201).json(detailResponse(serializePortalDevelopment(row)));
  })
);

router.patch(
  "/developments/:id",
  requirePortal("real-estate-developments:listings:listings:edit"),
  writeLimiter,
  requireAccountCapability("can_manage_listings"),
  validate({ body: portalDevelopmentSchema.partial() }),
  asyncHandler(async (req, res) => {
    const current = await ownDevelopment(req, req.params.id);
    if (current.moderation_status === "archived") {
      throw AppError.conflict("An archived development cannot be edited.");
    }
    const { submit, ...payload } = req.body;
    if (submit && !holdsPortal(req, "real-estate-developments:listings:status:submit")) {
      throw AppError.forbidden("Your role does not allow submitting developments for review.");
    }
    await assertOwnDevelopmentMedia(req, payload, current.id);
    const edited = Object.keys(payload).length > 0;
    // Approval covers the version a moderator reviewed: a published development the developer
    // changes in any way (a unit, a milestone, a photo) waits for a moderator, while the site
    // keeps the approved version (0061). Captured before the change is written.
    const wasLive = current.moderation_status === "published";
    if (wasLive && edited) {
      await beginDeveloperChange({ projectId: current.id, userId: req.auth.user.id, change: "Details edited" });
    }
    if (edited) {
      await upsertDevelopment({ identifier: current.public_id, payload, userId: req.auth.user.id });
    }
    if (submit && !wasLive) {
      // Resubmission: back into the queue, off the public site, the old reason cleared.
      await execute(
        "UPDATE projects SET moderation_status = 'pending', rejection_reason = NULL, is_publicly_visible = 0, updated_at = NOW(3) WHERE id = ?",
        [current.id]
      );
      await callProcedure("sp_refresh_project_search", [current.id]);
    }
    const row = await ownDevelopment(req, current.public_id);
    await auditFromRequest(req, {
      action: submit ? "development.resubmitted" : "development.updated",
      subjectType: "project",
      subjectId: row.id,
      subjectLabel: row.name,
      metadata: { moderationStatus: row.moderation_status },
    });
    return res.json(detailResponse(serializePortalDevelopment(row)));
  })
);

export default router;
