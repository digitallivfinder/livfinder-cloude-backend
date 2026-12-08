import { menuPermissionCatalog } from "./menuPermissions.js";
import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../middleware/errors.js";
import { validate, q } from "../../middleware/validation.js";
import { writeLimiter } from "../../middleware/rateLimit.js";
import { holdsMenu, requireAuth, requireAdmin, requirePermission, requireMenu, requireStepUp } from "../../middleware/auth.js";
import { assertListingMenu, menuRootCategoryIds, moderationAction, scopeListingParam, scopeDevelopmentParam } from "./admin.shared.js";
import { detailResponse, listResponse } from "../../utils/http.js";
import { AppError } from "../../utils/errors.js";
import { execute, query, queryOne, queryValue } from "../../db/query.js";
import { CATEGORY_AVAILABILITY, SITE_MODES, readSiteStatus } from "../public/siteStatus.js";
import { CATEGORY_DEFINITIONS, resolveCategory } from "../../utils/categories.js";
import { revisionForReview } from "../listings/listingRevisions.service.js";
import { projectRevisionForReview } from "../projects/projectRevisions.service.js";
import { auditFromRequest } from "../system/audit.service.js";
import * as dashboard from "./admin.dashboard.js";
import { SEO_PERIODS, seoAnalytics } from "./admin.seo.js";
import * as seoPages from "../seo/seoPages.service.js";
import * as catalog from "./admin.catalog.js";
import * as crm from "./admin.crm.js";
import * as content from "./admin.content.js";
import * as settings from "./admin.settings.js";
import { LOOKUP_KINDS, lookupOptions } from "./admin.lookup.js";
import { loadOptionSets } from "../options/optionSets.js";
import { csvList as optionNames } from "../../utils/columnFilters.js";
import "../options/filterOptionSets.js";
import * as mutations from "./admin.mutations.js";
import * as countryGroups from "./countryGroups.js";
import { documentFile } from "../leads/portalLeads.service.js";
import { API_SCOPES } from "../../middleware/apiClient.js";
import { assertAddonActive } from "../accounts/addons.service.js";
import { createFeedToken, revokeFeedToken } from "../leads/leadFeedTokens.service.js";
import { WEBHOOK_EVENTS, createWebhook, deleteWebhook, listDeliveries, rotateWebhookSecret, sendTestEvent, updateWebhook } from "../leads/webhooks.service.js";
import { createApiClient, revokeApiClient, updateApiClient } from "../portal/organization.service.js";
import { sendLeadDocument } from "../leads/leads.routes.js";
import { DEVELOPMENTS_ROOT_ID, sellerTypeChangePreview, setSellerType } from "../accounts/sellerType.js";
import * as teamInvitations from "../accounts/teamInvitation.service.js";
import { adminPermissionUniverse } from "../auth/adminPermissions.js";
import { toAdminPermissions } from "../auth/adminPermissions.js";
import { allPermissionCodes } from "../auth/rbac.js";
import { sendAccountSetupEmail } from "../auth/auth.service.js";
import { adminCompanyCreateSchema, adminIndividualCreateSchema, createCompanyByAdmin, createIndividualByAdmin } from "./admin.accountCreation.js";
import { archiveAdminContact, contactWriteSchema, createAdminContact, updateAdminContact } from "./admin.contacts.js";
import { packageAccessSummary, setPaymentsRequired } from "../accounts/entitlement.js";
import { listActivity } from "./admin.activity.js";

const router = Router();

// Admin is gated twice: a platform role to enter at all, and a specific
// permission on every route. Hidden nav is a convenience, never the control.
router.use(requireAuth, requireAdmin);

const listQuery = z
  .object({
    page: z.coerce.number().int().min(1).max(5000).optional(),
    pageSize: z.coerce.number().int().min(1).max(200).optional(),
    // Header filters send several values comma-separated, so every key one can write allows a
    // list (up to 400 characters); the list functions validate each value.
    status: z.string().trim().max(400).optional(),
    category: z.string().trim().max(40).optional(),
    search: z.string().trim().max(200).optional(),
    sort: z.string().trim().max(40).optional(),
    owner: z.string().trim().max(200).optional(),
    location: z.string().trim().max(400).optional(),
    country: z.string().trim().max(400).optional(),
    developer: z.string().trim().max(400).optional(),
    // The Companies/Individuals "Package" filter — a plan's numeric id, matching what
    // `options.packages()` publishes. Missing here, `validate()` stripped it from every
    // request before the repository functions ever saw it.
    package: z.string().trim().max(400).optional(),
    // Developments. These were sent by the screen and stripped here, so six of
    // its eight selects reached the repository as nothing at all.
    developmentStatus: z.string().trim().max(400).optional(),
    projectType: z.string().trim().max(40).optional(),
    propertyType: z.string().trim().max(400).optional(),
    handoverYear: z.string().trim().max(4).optional(),
    priceMin: z.string().trim().max(20).optional(),
    priceMax: z.string().trim().max(20).optional(),
    q: z.string().trim().max(200).optional(),
    author: z.string().trim().max(120).optional(),
    type: z.string().trim().max(400).optional(),
    folder: z.string().trim().max(500).optional(),
    usage: z.string().trim().max(40).optional(),
    targetType: z.string().trim().max(400).optional(),
    rating: z.string().trim().max(400).optional(),
    priority: z.string().trim().max(400).optional(),
    entityType: z.string().trim().max(400).optional(),
    reason: z.string().trim().max(400).optional(),
    severity: z.string().trim().max(400).optional(),
    source: z.string().trim().max(400).optional(),
    inquiryType: z.string().trim().max(400).optional(),
    agent: z.string().trim().max(400).optional(),
    property: z.string().trim().max(64).optional(),
    community: z.string().trim().max(120).optional(),
    organizationId: z.string().trim().max(64).optional(),
    roleId: z.string().trim().max(400).optional(),
    parentId: z.string().trim().max(64).optional(),
    parent: z.string().trim().max(64).optional(),
    from: z.string().trim().max(30).optional(),
    to: z.string().trim().max(30).optional(),
  })
  .partial()
  // Table header filters add their own keys per list (see `applyColumnFilters`); each list
  // function reads only the keys its spec names and binds every value, so any other key is inert.
  .catchall(z.string().trim().max(400));

const params = (req) => q(req) || {};

/* -------------------------------------------------------------------------- */
/* Dashboard                                                                   */
/* -------------------------------------------------------------------------- */

router.get(
  "/dashboard",
  requirePermission("analytics.view", "listings.view", "users.view"),
  requireMenu("dashboard:dashboard:dashboard:view"),
  asyncHandler(async (req, res) => res.json(detailResponse(await dashboard.adminDashboard({ period: String(req.query.period ?? "30") }))))
);

// SEO & Analytics: live traffic, sitemap coverage and SEO checks on public listings (admin.seo.js).
router.get(
  "/seo-analytics",
  requirePermission("analytics.view"),
  requireMenu("settings:seo-analytics:seo-analytics:view"),
  validate({ query: z.object({ period: z.enum(Object.keys(SEO_PERIODS)).optional() }) }),
  asyncHandler(async (req, res) => res.json(detailResponse(await seoAnalytics({ period: req.query.period }))))
);

// SEO → Pages: hand-written title, description, H1, intro, FAQ and noindex for one public URL.
const seoPageSchema = z.object({
  path: z.string().trim().min(1).max(700),
  title: z.string().trim().max(255).optional().nullable(),
  description: z.string().trim().max(500).optional().nullable(),
  h1: z.string().trim().max(255).optional().nullable(),
  keywords: z.string().trim().max(500).optional().nullable(),
  ogImage: z.string().trim().url().max(700).optional().nullable().or(z.literal("")),
  introHtml: z.string().max(20_000).optional().nullable(),
  faq: z
    .array(z.object({ question: z.string().trim().max(300), answer: z.string().trim().max(2000) }))
    .max(20)
    .optional(),
  noindex: z.boolean().optional(),
  active: z.boolean().optional(),
});

router.get(
  "/seo/pages",
  requirePermission("seo.view"),
  validate({ query: z.object({ search: z.string().trim().max(200).optional(), page: z.coerce.number().int().min(1).optional(), pageSize: z.coerce.number().int().min(1).max(100).optional() }) }),
  asyncHandler(async (req, res) => res.json(await seoPages.listSeoPages(params(req))))
);

router.get(
  "/seo/pages/:id",
  requirePermission("seo.view"),
  asyncHandler(async (req, res) => res.json(detailResponse(await seoPages.getSeoPage(Number(req.params.id) || 0))))
);

router.post(
  "/seo/pages",
  writeLimiter,
  requirePermission("seo.edit"),
  validate({ body: seoPageSchema }),
  asyncHandler(async (req, res) => {
    const page = await seoPages.createSeoPage({ payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "seo.page_created", subjectType: "seo_page", subjectLabel: page.path, changes: req.body });
    return res.status(201).json(detailResponse(page));
  })
);

router.patch(
  "/seo/pages/:id",
  writeLimiter,
  requirePermission("seo.edit"),
  validate({ body: seoPageSchema.partial() }),
  asyncHandler(async (req, res) => {
    const page = await seoPages.updateSeoPage({ id: Number(req.params.id) || 0, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "seo.page_updated", subjectType: "seo_page", subjectLabel: page.path, changes: req.body });
    return res.json(detailResponse(page));
  })
);

router.delete(
  "/seo/pages/:id",
  writeLimiter,
  requirePermission("seo.edit"),
  asyncHandler(async (req, res) => {
    const result = await seoPages.deleteSeoPage(Number(req.params.id) || 0);
    await auditFromRequest(req, { action: "seo.page_deleted", subjectType: "seo_page", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/categories/:category/dashboard",
  requirePermission("listings.view"),
  // Each category's Dashboard is its own permission (menuPermissions.js).
  requireMenu((req) => `${resolveCategory(req.params.category)?.listingType ?? req.params.category}:dashboard:dashboard:view`),
  validate({ query: z.object({ period: z.enum(["7d", "30d", "90d"]).optional() }) }),
  asyncHandler(async (req, res) => {
    // Developments live in `projects`, not `listings`, so they have their own reader.
    const result =
      req.params.category === "real-estate-developments"
        ? await dashboard.developmentsDashboard({ period: req.query.period })
        : await dashboard.categoryDashboard(req.params.category, { period: req.query.period });
    if (!result) throw AppError.notFound("Unknown category.");
    return res.json(detailResponse(result));
  })
);

/* -------------------------------------------------------------------------- */
/* Menu permissions on a category's leads and contacts (menuPermissions.js)    */
/* -------------------------------------------------------------------------- */

const LISTING_TYPES = CATEGORY_DEFINITIONS.map((definition) => definition.listingType);

/**
 * A category page's list: the `category` it asks for must be one where the caller holds
 * `<category>:<page>:<row>:<action>`. A list across every category (no category it can resolve)
 * needs that key in every category. The lists default to Real Estate, as listAdminLeads does.
 */
function requireCategoryListMenu(pageRowAction) {
  return requireMenu((req) => {
    const asked = req.query?.category ?? "real-estate";
    const category = resolveCategory(asked)?.listingType;
    if (category) return `${category}:${pageRowAction}`;
    return LISTING_TYPES.every((type) => holdsMenu(req, `${type}:${pageRowAction}`)) ? `${LISTING_TYPES[0]}:${pageRowAction}` : null;
  });
}

/**
 * One lead: the key(s) in the lead's own category — `rowAction` may be a function of the request
 * returning several, all needed. Not found when the caller lacks one.
 */
function requireLeadMenu(rowAction) {
  return async (req, res, next) => {
    try {
      const row = await queryOne("SELECT root_category_id FROM leads WHERE (public_id = ? OR reference = ?) AND deleted_at IS NULL LIMIT 1", [req.params.id, req.params.id]);
      const category = row ? CATEGORY_DEFINITIONS.find((entry) => String(entry.rootId) === String(row.root_category_id))?.listingType : null;
      const actions = [typeof rowAction === "function" ? rowAction(req) : rowAction].flat();
      if (row && category && !actions.every((action) => holdsMenu(req, `${category}:leads:leads:${action}`))) throw AppError.notFound("That lead was not found.");
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

/** A contact can hold leads in several categories: the key in at least one of them. */
/**
 * A contact's Contacts key. A contact has no category of its own, so one that is open is checked
 * in the categories of its leads (any of them will do); a new contact, or one with no leads, in
 * any category.
 */
const requireContactMenu = (action) => async (req, res, next) => {
  try {
    let types = LISTING_TYPES;
    if (req.params?.id) {
      const rows = await query(
        `SELECT DISTINCT COALESCE(l.root_category_id, IF(l.project_id IS NULL, NULL, ?)) AS root_id
           FROM leads l JOIN crm_contacts c ON c.id = l.contact_id
          WHERE c.public_id = ? AND l.deleted_at IS NULL`,
        [DEVELOPMENTS_ROOT_ID, req.params.id]
      );
      const own = rows.map((entry) => CATEGORY_DEFINITIONS.find((definition) => String(definition.rootId) === String(entry.root_id))?.listingType).filter(Boolean);
      if (own.length) types = own;
    }
    if (types.some((type) => holdsMenu(req, `${type}:contacts:contacts:${action}`))) return next();
    throw req.params?.id ? AppError.notFound("That contact was not found.") : AppError.forbidden();
  } catch (error) {
    return next(error);
  }
};

/** Each location level is its own row under Manage → Locations. */
const LOCATION_ROWS = { country: "countries", state: "states", city: "cities", district: "communities", community: "communities", sub_community: "sub-communities" };
const locationKey = (level, action) => (LOCATION_ROWS[level] ? `manage:locations:${LOCATION_ROWS[level]}:${action}` : null);

/** A location write: the key for the level being written (the body's, else the row's own). */
function requireLocationMenu(action) {
  return async (req, res, next) => {
    try {
      let level = req.body?.level;
      if (!level && req.params?.id) {
        level = await queryValue("SELECT level FROM locations WHERE id = ? OR public_id = ? OR slug = ? LIMIT 1", [
          /^\d+$/.test(String(req.params.id)) ? Number(req.params.id) : 0, req.params.id, req.params.id,
        ]);
      }
      const key = locationKey(level, action);
      if (key && !holdsMenu(req, key)) throw AppError.forbidden();
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

/** Review decisions: hiding is Reject, showing again is Publish, archiving and restoring Archive. */
const REPORT_ACTION_KEYS = Object.freeze({
  assign: "manage:reports:reports:assign",
  note: "manage:reports:reports:edit",
});

const REVIEW_ACTIONS = { hide: "reject", unhide: "publish", archive: "archive", restore: "archive" };

/* -------------------------------------------------------------------------- */
/* Listings                                                                    */
/* -------------------------------------------------------------------------- */

router.get(
  "/listings",
  requirePermission("listings.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) =>
    res.json(await catalog.listAdminListings({ ...params(req), scopedRootIds: menuRootCategoryIds(req, "listings.view", "approvals.view") }))
  )
);

router.get(
  "/listings/:id",
  requirePermission("listings.view"),
  asyncHandler(async (req, res) => {
    const { getListingDetail } = await import("../listings/listings.repository.js");
    const { listListingMedia } = await import("../media/listingMedia.service.js");
    const result = await getListingDetail({ publicId: req.params.id, reference: req.params.id }, { source: "any", includePrivate: true });
    if (!result) throw AppError.notFound("That listing was not found.");
    assertListingMenu(req, result.raw.root_category_id, "listings.view", "approvals.view");
    const [[summary], engagement, media] = await Promise.all([
      catalog.listAdminListings({ search: result.raw.reference, pageSize: 1 }).then((page) => page.items),
      crm.getAdminListingEngagement({ listingId: result.raw.id }),
      // The full media list, every type, exactly as the client portal detail
      // endpoint returns it — the serializer's `gallery` is filtered to
      // `media_type = 'image'`, which hides image files uploaded as a floor plan
      // or document.
      listListingMedia(result.raw.id, { includePrivate: true }),
    ]);
    return res.json(
      detailResponse({
        ...result.detail,
        admin: summary ?? null,
        status: result.raw.status,
        moderationStatus: result.raw.moderation_status,
        // The moderator's own screen showed "Rejected" with no reason (developments show it).
        // Only while rejected: a reason belongs to one rejection.
        rejectionReason: result.raw.moderation_status === "rejected" ? result.raw.rejection_reason || null : null,
        engagement,
        mediaItems: media,
        // An owner's changes to this live listing waiting for approval, with the comparison
        // against the approved version the site still shows (0060).
        pendingChanges: await revisionForReview(result.raw.id),
        // The quality score and its breakdown, as the owner sees it in the portal.
        quality: await (await import("../quality/listingQuality.js")).computeListingQuality(result.raw.id),
      })
    );
  })
);

/**
 * One decision on many listings (Phase 7): a company's first feed can bring in hundreds at once.
 * Each listing is decided on its own, held to the caller's category scope, and reported back; one
 * that cannot be decided never stops the rest.
 */
router.post(
  "/listings/moderation/bulk",
  writeLimiter,
  requirePermission("listings.moderate"),
  validate({
    body: z.object({
      ids: z.array(z.string().trim().min(1).max(64)).min(1, "Choose at least one listing.").max(200, "Decide at most 200 at once."),
      decision: z.enum(["approve", "reject", "approve_changes", "reject_changes"]),
      reason: z.string().trim().max(500).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const { ids, decision, reason } = req.body;
    if (decision.startsWith("reject") && !reason) {
      throw AppError.validation("Some information is invalid.", { reason: "Tell the owners why." });
    }
    const results = [];
    for (const id of [...new Set(ids)]) {
      try {
        const row = await queryOne("SELECT root_category_id FROM listings WHERE (public_id = ? OR reference = ?) AND deleted_at IS NULL LIMIT 1", [id, id]);
        if (!row) throw AppError.notFound("That listing was not found.");
        assertListingMenu(req, row.root_category_id, moderationAction(decision));
        const result = await mutations.moderateListing({ identifier: id, decision, reason, userId: req.auth.user.id });
        results.push({ id, ok: true, status: result.status, changes: result.changes ?? null });
      } catch (error) {
        results.push({ id, ok: false, error: error?.expose === false ? "Something went wrong on our side." : error?.message || "Not decided." });
      }
    }
    const done = results.filter((result) => result.ok).length;
    await auditFromRequest(req, {
      action: `listing.bulk_${decision}`,
      subjectType: "listing",
      subjectLabel: `${done} of ${results.length}`,
      metadata: { ids, reason: reason ?? null, failed: results.filter((result) => !result.ok).map((result) => result.id) },
    });
    return res.json(detailResponse({ decided: done, failed: results.length - done, results }));
  })
);

router.patch(
  "/listings/:id/moderation",
  writeLimiter,
  // Approve / reject, Archive and Feature are separate permissions; scopeListingParam checks the
  // decision's own key in the listing's category.
  requirePermission("listings.moderate", "listings.archive", "listings.feature"),
  scopeListingParam("id", (req) => moderationAction(req.body?.decision)),
  validate({ body: mutations.moderateListingSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.moderateListing({ identifier: req.params.id, ...req.body, userId: req.auth.user.id });
    await auditFromRequest(req, {
      action: `listing.${req.body.decision}`,
      subjectType: "listing",
      subjectLabel: req.params.id,
      changes: req.body,
    });
    return res.json(detailResponse(result));
  })
);

router.patch(
  "/listings/:id",
  writeLimiter,
  requirePermission("listings.edit"),
  asyncHandler(async (req, res) => {
    const { updateListingSchema } = await import("../listings/listings.schemas.js");
    const payload = updateListingSchema.parse(req.body);
    const { getListingOwnership } = await import("../listings/listings.repository.js");
    const { updateListing } = await import("../listings/listings.service.js");
    const listing = await getListingOwnership({ publicId: req.params.id, reference: req.params.id });
    if (!listing) throw AppError.notFound("That listing was not found.");
    assertListingMenu(req, listing.root_category_id, "listings.edit");
    await updateListing({
      listing,
      payload,
      userId: req.auth.user.id,
      accountId: listing.account_id,
      organizationId: listing.organization_id,
    });
    await auditFromRequest(req, { action: "listing.updated", subjectType: "listing", subjectId: listing.id, changes: payload });
    return res.json(detailResponse({ id: listing.public_id, updated: true }));
  })
);

router.delete(
  "/listings/:id",
  writeLimiter,
  requirePermission("listings.delete"),
  scopeListingParam("id", "listings.delete"),
  asyncHandler(async (req, res) => {
    const result = await mutations.deleteAdminListing({ identifier: req.params.id, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "listing.deleted", subjectType: "listing", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

/* -------------------------------------------------------------------------- */
/* Developments                                                                */
/* -------------------------------------------------------------------------- */

router.get(
  "/developments",
  requirePermission("developments.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await catalog.listAdminDevelopments(params(req))))
);

router.post(
  "/developments",
  writeLimiter,
  requirePermission("developments.create"),
  validate({ body: mutations.developmentSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertDevelopment({ identifier: null, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "development.created", subjectType: "project", subjectLabel: result.id, changes: req.body });
    return res.status(201).json(detailResponse(result));
  })
);

router.patch(
  "/developments/:id",
  writeLimiter,
  requirePermission("developments.edit"),
  scopeDevelopmentParam("id", ["developments:edit"]),
  validate({ body: mutations.developmentSchema.partial().extend({ name: z.string().trim().min(1).max(200) }) }),
  asyncHandler(async (req, res) => {
    // Same rule as listings: a rejection has to tell the developer why.
    if (req.body.moderationStatus === "rejected" && !String(req.body.rejectionReason || "").trim()) {
      throw AppError.validation("Some information is invalid.", {
        rejectionReason: "A reason is required to reject a development.",
      });
    }
    const result = await mutations.upsertDevelopment({ identifier: req.params.id, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "development.updated", subjectType: "project", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.delete(
  "/developments/:id",
  writeLimiter,
  requirePermission("developments.delete"),
  scopeDevelopmentParam("id", ["developments:delete"]),
  asyncHandler(async (req, res) => {
    const result = await mutations.archiveDevelopment({ identifier: req.params.id });
    await auditFromRequest(req, { action: "development.archived", subjectType: "project", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/developments/:id",
  requirePermission("developments.view"),
  asyncHandler(async (req, res) => {
    const result = await catalog.getAdminDevelopment(req.params.id);
    if (!result) throw AppError.notFound("That development was not found.");
    // A developer's changes waiting for approval, compared with the approved version (0061).
    const project = await queryOne("SELECT id FROM projects WHERE public_id = ? OR slug = ?", [req.params.id, req.params.id]);
    return res.json(detailResponse({ ...result, pendingChanges: project ? await projectRevisionForReview(project.id) : null }));
  })
);

router.patch(
  "/developments/:id/changes",
  writeLimiter,
  requirePermission("developments.edit"),
  scopeDevelopmentParam(),
  // Deciding a developer's changes is Development approvals, not editing the development.
  requireMenu((req) => `real-estate-developments:listings:approvals:${String(req.body?.decision).startsWith("approve") ? "approve" : "reject"}`),
  validate({ body: mutations.developmentChangesSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.decideDevelopmentChanges({ identifier: req.params.id, ...req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: `development.changes_${req.body.decision}d`, subjectType: "project", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/developers",
  requirePermission("listings.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json({ data: await catalog.listDevelopers(params(req)) }))
);

router.get(
  "/developers/:id",
  requirePermission("listings.view"),
  asyncHandler(async (req, res) => {
    const developer = await catalog.getDeveloper(req.params.id);
    if (!developer) throw AppError.notFound("That developer was not found.");
    return res.json(detailResponse(developer));
  })
);

/* -------------------------------------------------------------------------- */
/* Companies, individuals, agents                                              */
/* -------------------------------------------------------------------------- */

router.get(
  "/companies",
  requirePermission("companies.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await catalog.listAdminCompanies({ ...params(req), packageId: params(req).package })))
);

/**
 * Admin "Add Company" / "Add Individual": a real account, approved, with a set-up email to the
 * owner (admin.accountCreation.js). The drawers used to add a row in the browser only.
 */
router.post(
  "/companies",
  writeLimiter,
  requirePermission("companies.create"),
  validate({ body: adminCompanyCreateSchema }),
  asyncHandler(async (req, res) => {
    const result = await createCompanyByAdmin({ payload: req.body, userId: req.auth.user.id, ip: req.ip });
    await auditFromRequest(req, { action: "company.created", subjectType: "organization", subjectLabel: result.id, changes: { name: req.body.name, email: req.body.email } });
    return res.status(201).json(detailResponse(result));
  })
);

router.post(
  "/individuals",
  writeLimiter,
  requirePermission("individuals.create"),
  validate({ body: adminIndividualCreateSchema }),
  asyncHandler(async (req, res) => {
    const result = await createIndividualByAdmin({ payload: req.body, userId: req.auth.user.id, ip: req.ip });
    await auditFromRequest(req, { action: "individual.created", subjectType: "user", subjectLabel: result.id, changes: { email: req.body.email } });
    return res.status(201).json(detailResponse(result));
  })
);

router.get(
  "/companies/:id",
  requirePermission("companies.view"),
  asyncHandler(async (req, res) => {
    const company = await catalog.getAdminCompany(req.params.id);
    if (!company) throw AppError.notFound("That company was not found.");
    return res.json(detailResponse(company));
  })
);

router.patch(
  "/companies/:id/verification",
  writeLimiter,
  requirePermission("companies.verify"),
  validate({ body: mutations.verificationDecisionSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.decideVerification({
      subjectType: "organization",
      identifier: req.params.id,
      ...req.body,
      userId: req.auth.user.id,
    });
    await auditFromRequest(req, {
      action: `organization.verification_${req.body.decision}`,
      subjectType: "organization",
      subjectLabel: req.params.id,
      changes: req.body,
    });
    return res.json(detailResponse(result));
  })
);

/* An agent's own verification: the agent uploads from My Profile, LivFinder decides here. */
router.get(
  "/companies/:id/agents/:agentId/verification",
  requirePermission("companies.verify"),
  asyncHandler(async (req, res) => {
    const result = await catalog.getCompanyAgentVerification(req.params.id, req.params.agentId);
    if (!result) throw AppError.notFound("That agent was not found on this company.");
    return res.json(detailResponse(result));
  })
);

router.patch(
  "/companies/:id/agents/:agentId/verification",
  writeLimiter,
  requirePermission("companies.verify"),
  validate({ body: mutations.verificationDecisionSchema }),
  asyncHandler(async (req, res) => {
    const found = await catalog.getCompanyAgentVerification(req.params.id, req.params.agentId);
    if (!found) throw AppError.notFound("That agent was not found on this company.");
    const result = await mutations.decideVerification({
      subjectType: "agent",
      identifier: req.params.agentId,
      ...req.body,
      userId: req.auth.user.id,
    });
    await auditFromRequest(req, {
      action: `agent.verification_${req.body.decision}`,
      subjectType: "agent",
      subjectLabel: req.params.agentId,
      changes: req.body,
    });
    return res.json(detailResponse(result));
  })
);

router.patch(
  "/companies/:id/status",
  writeLimiter,
  requirePermission("companies.suspend"),
  validate({ body: mutations.accountStateSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.setOrganizationState({ identifier: req.params.id, ...req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "organization.status_changed", subjectType: "organization", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.patch(
  "/companies/:id/category-access",
  writeLimiter,
  requirePermission("categoryAccess.decide"),
  // Approving and rejecting a category request are separate permissions (revoke is a rejection).
  requireMenu((req) => `manage:categories:requests:${req.body?.decision === "approve" ? "approve" : "reject"}`),
  validate({ body: mutations.categoryAccessSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.decideCategoryAccess({
      organizationPublicId: req.params.id,
      ...req.body,
      userId: req.auth.user.id,
    });
    await auditFromRequest(req, { action: "category_access.decided", subjectType: "organization", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.patch(
  "/individuals/:id/category-access",
  writeLimiter,
  requirePermission("categoryAccess.decide"),
  // Approving and rejecting a category request are separate permissions (revoke is a rejection).
  requireMenu((req) => `manage:categories:requests:${req.body?.decision === "approve" ? "approve" : "reject"}`),
  validate({ body: mutations.categoryAccessSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.decideCategoryAccess({
      userPublicId: req.params.id,
      ...req.body,
      userId: req.auth.user.id,
    });
    await auditFromRequest(req, { action: "category_access.decided", subjectType: "account", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/individuals",
  requirePermission("individuals.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await catalog.listAdminIndividuals({ ...params(req), packageId: params(req).package })))
);

router.get(
  "/individuals/:id",
  requirePermission("individuals.view"),
  asyncHandler(async (req, res) => {
    const individual = await catalog.getAdminIndividual(req.params.id);
    if (!individual) throw AppError.notFound("That account was not found.");
    return res.json(detailResponse(individual));
  })
);

/**
 * Company, agent and package writes.
 *
 * The admin screens for all three were already built; none of them had an endpoint to submit
 * to, so every "Save" updated React state and was gone on reload.
 */
router.patch(
  "/companies/:id",
  writeLimiter,
  requirePermission("companies.edit"),
  validate({ body: mutations.organizationProfileSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.updateOrganizationProfile({ identifier: req.params.id, payload: req.body });
    await auditFromRequest(req, { action: "company.updated", subjectType: "organization", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

/*
 * Account type: Company or Developer (sellerType.js). Developments access follows the type —
 * a company leaving Developer loses it and its projects go back to draft, off the website. The
 * GET says how many projects that would hide, for the confirm dialog.
 */
async function companyAccountId(identifier) {
  const id = await queryValue("SELECT account_id FROM organizations WHERE (public_id = ? OR slug = ?) AND deleted_at IS NULL LIMIT 1", [identifier, identifier]);
  if (!id) throw AppError.notFound("That company was not found.");
  return Number(id);
}

router.get(
  "/companies/:id/seller-type",
  requirePermission("companies.view"),
  asyncHandler(async (req, res) => {
    const accountId = await companyAccountId(req.params.id);
    const sellerType = await queryValue("SELECT seller_type FROM accounts WHERE id = ?", [accountId]);
    return res.json(detailResponse({ sellerType, ...(await sellerTypeChangePreview(accountId)) }));
  })
);

router.patch(
  "/companies/:id/seller-type",
  writeLimiter,
  requirePermission("companies.edit"),
  validate({ body: z.object({ sellerType: z.enum(["company", "developer"]) }) }),
  asyncHandler(async (req, res) => {
    const accountId = await companyAccountId(req.params.id);
    const result = await setSellerType({ accountId, sellerType: req.body.sellerType, userId: req.auth.user.id });
    await auditFromRequest(req, {
      action: "company.seller_type_changed",
      subjectType: "organization",
      subjectLabel: req.params.id,
      changes: req.body,
      metadata: { projectsHidden: result.projectsHidden },
    });
    return res.json(detailResponse(result));
  })
);

/*
 * Team invitations on a company's behalf: the same emailed 7-day link the portal's Agents / Team
 * screen sends, so a profile an admin added can be given a login. Writes need step-up and are
 * audited; the email names LivFinder as the sender.
 */
async function companyOrganizationId(identifier) {
  const id = await queryValue("SELECT id FROM organizations WHERE (public_id = ? OR slug = ?) AND deleted_at IS NULL LIMIT 1", [identifier, identifier]);
  if (!id) throw AppError.notFound("That company was not found.");
  return Number(id);
}
const ADMIN_INVITER = "The LivFinder team";

router.get(
  "/companies/:id/invitations",
  requirePermission("companies.view"),
  asyncHandler(async (req, res) => res.json(listResponse(await teamInvitations.listInvitations(await companyOrganizationId(req.params.id)))))
);

router.post(
  "/companies/:id/invitations",
  writeLimiter,
  requirePermission("companies.edit"),
  requireStepUp(),
  validate({ body: teamInvitations.invitationCreateSchema }),
  asyncHandler(async (req, res) => {
    const organizationId = await companyOrganizationId(req.params.id);
    const invitation = await teamInvitations.createInvitation({ organizationId, payload: req.body, userId: req.auth.user.id, inviterLabel: ADMIN_INVITER });
    await auditFromRequest(req, { action: "team.invited", subjectType: "organization", subjectId: organizationId, subjectLabel: req.body.email, changes: { role: req.body.role, byAdmin: true } });
    return res.status(201).json(detailResponse(invitation));
  })
);

router.post(
  "/companies/:id/invitations/:invitationId/resend",
  writeLimiter,
  requirePermission("companies.edit"),
  requireStepUp(),
  asyncHandler(async (req, res) => {
    const organizationId = await companyOrganizationId(req.params.id);
    const invitation = await teamInvitations.resendInvitation({ organizationId, publicId: req.params.invitationId, userId: req.auth.user.id, inviterLabel: ADMIN_INVITER });
    return res.json(detailResponse(invitation));
  })
);

router.delete(
  "/companies/:id/invitations/:invitationId",
  writeLimiter,
  requirePermission("companies.edit"),
  requireStepUp(),
  asyncHandler(async (req, res) => {
    const organizationId = await companyOrganizationId(req.params.id);
    const result = await teamInvitations.revokeInvitation({ organizationId, publicId: req.params.invitationId });
    await auditFromRequest(req, { action: "team.invitation_revoked", subjectType: "organization", subjectId: organizationId, subjectLabel: req.params.invitationId });
    return res.json(detailResponse(result));
  })
);

router.post(
  "/companies/:id/password-reset",
  writeLimiter,
  requirePermission("companies.edit"),
  requireStepUp(),
  validate({ body: mutations.companyPasswordResetSchema }),
  asyncHandler(async (req, res) => {
    const { userId, ...result } = await mutations.resetCompanyPassword({ identifier: req.params.id, ...req.body, ip: req.ip });
    await auditFromRequest(req, {
      action: "company.password_reset",
      subjectType: "user",
      subjectId: userId,
      subjectLabel: req.params.id,
      changes: { method: req.body.method, sentTo: result.sentTo },
    });
    res.setHeader("Cache-Control", "no-store");
    return res.json(detailResponse(result));
  })
);

router.patch(
  "/companies/:id/package",
  writeLimiter,
  requirePermission("companies.edit", "finance.plans"),
  validate({ body: mutations.packageChangeSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.changeAccountPackage({ identifier: req.params.id, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, {
      action: result.scheduled ? "account.package_change_scheduled" : "account.package_changed",
      subjectType: "account",
      subjectLabel: req.params.id,
      changes: req.body,
    });
    return res.json(detailResponse(result));
  })
);

router.delete(
  "/companies/:id/package/scheduled",
  writeLimiter,
  requirePermission("companies.edit", "finance.plans"),
  asyncHandler(async (req, res) => {
    const result = await mutations.cancelAccountPackageChange({ identifier: req.params.id });
    await auditFromRequest(req, { action: "account.package_change_cancelled", subjectType: "account", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/companies/:id/integration",
  requirePermission("companies.view"),
  asyncHandler(async (req, res) => res.json(detailResponse(await catalog.getCompanyIntegration(req.params.id))))
);

/* The company's integration, managed on its behalf: the same services and rules as its portal. */

const integrationWrite = [writeLimiter, requirePermission("companies.edit"), requireStepUp()];
const owningAccount = async (req) => catalog.integrationAccount(req.params.id);
const allowedIps = z.array(z.string().trim().max(64)).max(20);
const webhookBody = z.object({
  name: z.string().trim().min(1).max(160),
  url: z.string().trim().url("Give the full https:// address of the endpoint.").max(700),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, "Choose at least one event.").max(WEBHOOK_EVENTS.length),
});
const auditIntegration = (req, action, subjectLabel, changes) =>
  auditFromRequest(req, { action, subjectType: "organization", subjectLabel, changes, metadata: { company: req.params.id } });

router.post(
  "/companies/:id/integration/keys",
  ...integrationWrite,
  validate({
    body: z.object({
      name: z.string().trim().min(1).max(120),
      scopes: z.array(z.enum(API_SCOPES)).min(1, "Choose at least one scope.").max(API_SCOPES.length),
      allowedIps: allowedIps.optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const { accountId, organizationId } = await owningAccount(req);
    await assertAddonActive(accountId, "integrations");
    const created = await createApiClient({
      accountId, organizationId, name: req.body.name, scopes: [...new Set(req.body.scopes)], allowedIps: req.body.allowedIps || [], userId: req.auth.user.id,
    });
    await auditIntegration(req, "api_client.created", req.body.name, { scopes: created.scopes });
    return res.status(201).json(detailResponse(created));
  })
);

router.patch(
  "/companies/:id/integration/keys/:keyId",
  ...integrationWrite,
  validate({ body: z.object({ name: z.string().trim().min(1).max(120).optional(), allowedIps: allowedIps.optional() }) }),
  asyncHandler(async (req, res) => {
    const { accountId } = await owningAccount(req);
    await updateApiClient({ accountId, publicId: req.params.keyId, ...req.body });
    await auditIntegration(req, "api_client.updated", req.params.keyId, req.body);
    return res.json(detailResponse({ updated: true }));
  })
);

router.delete(
  "/companies/:id/integration/keys/:keyId",
  ...integrationWrite,
  asyncHandler(async (req, res) => {
    const { accountId } = await owningAccount(req);
    await revokeApiClient({ accountId, publicId: req.params.keyId });
    await auditIntegration(req, "api_client.revoked", req.params.keyId);
    return res.json(detailResponse({ revoked: true }));
  })
);

router.post(
  "/companies/:id/integration/webhooks",
  ...integrationWrite,
  validate({ body: webhookBody }),
  asyncHandler(async (req, res) => {
    const { accountId } = await owningAccount(req);
    await assertAddonActive(accountId, "integrations");
    const created = await createWebhook({ accountId, ...req.body, userId: req.auth.user.id });
    await auditIntegration(req, "webhook.created", created.id, { url: req.body.url, events: req.body.events });
    return res.status(201).json(detailResponse(created));
  })
);

router.patch(
  "/companies/:id/integration/webhooks/:hookId",
  ...integrationWrite,
  validate({ body: webhookBody.partial().extend({ status: z.enum(["active", "paused"]).optional() }) }),
  asyncHandler(async (req, res) => {
    const { accountId } = await owningAccount(req);
    const result = await updateWebhook({ accountId, publicId: req.params.hookId, ...req.body });
    await auditIntegration(req, "webhook.updated", req.params.hookId, req.body);
    return res.json(detailResponse(result));
  })
);

router.delete(
  "/companies/:id/integration/webhooks/:hookId",
  ...integrationWrite,
  asyncHandler(async (req, res) => {
    const { accountId } = await owningAccount(req);
    await deleteWebhook({ accountId, publicId: req.params.hookId });
    await auditIntegration(req, "webhook.deleted", req.params.hookId);
    return res.json(detailResponse({ deleted: true }));
  })
);

router.post(
  "/companies/:id/integration/webhooks/:hookId/rotate-secret",
  ...integrationWrite,
  asyncHandler(async (req, res) => {
    const { accountId } = await owningAccount(req);
    const result = await rotateWebhookSecret({ accountId, publicId: req.params.hookId });
    await auditIntegration(req, "webhook.secret_rotated", req.params.hookId);
    return res.json(detailResponse(result));
  })
);

router.post(
  "/companies/:id/integration/webhooks/:hookId/test",
  ...integrationWrite,
  asyncHandler(async (req, res) => {
    const { accountId } = await owningAccount(req);
    return res.json(detailResponse(await sendTestEvent({ accountId, publicId: req.params.hookId })));
  })
);

router.get(
  "/companies/:id/integration/webhooks/:hookId/deliveries",
  requirePermission("companies.view"),
  asyncHandler(async (req, res) => {
    const { accountId } = await owningAccount(req);
    return res.json({ data: await listDeliveries({ accountId, publicId: req.params.hookId }) });
  })
);

router.post(
  "/companies/:id/integration/lead-feeds",
  ...integrationWrite,
  validate({ body: z.object({ name: z.string().trim().min(1).max(120) }) }),
  asyncHandler(async (req, res) => {
    const { accountId } = await owningAccount(req);
    await assertAddonActive(accountId, "integrations");
    const created = await createFeedToken({ accountId, name: req.body.name, userId: req.auth.user.id });
    await auditIntegration(req, "lead_feed_token.created", created.id);
    return res.status(201).json(detailResponse(created));
  })
);

router.delete(
  "/companies/:id/integration/lead-feeds/:feedId",
  ...integrationWrite,
  asyncHandler(async (req, res) => {
    const { accountId } = await owningAccount(req);
    await revokeFeedToken({ accountId, publicId: req.params.feedId });
    await auditIntegration(req, "lead_feed_token.revoked", req.params.feedId);
    return res.json(detailResponse({ revoked: true }));
  })
);

/** Free access (0084): this account uses its package without paying, whatever the switch says. */
router.get(
  "/companies/:id/free-access",
  requirePermission("companies.view", "finance.plans"),
  asyncHandler(async (req, res) => res.json(detailResponse(await mutations.getAccountFreeAccess(req.params.id))))
);

router.put(
  "/companies/:id/free-access",
  writeLimiter,
  requirePermission("companies.edit", "finance.plans"),
  validate({ body: z.object({ enabled: z.boolean() }) }),
  asyncHandler(async (req, res) => {
    const result = await mutations.setAccountFreeAccess({ identifier: req.params.id, enabled: req.body.enabled, userId: req.auth.user.id });
    await auditFromRequest(req, {
      action: req.body.enabled ? "account.free_access_granted" : "account.free_access_removed",
      subjectType: "account",
      subjectLabel: req.params.id,
      changes: req.body,
    });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/companies/:id/addons",
  requirePermission("companies.view", "finance.plans"),
  asyncHandler(async (req, res) => res.json({ data: await mutations.listAccountAddonsFor(req.params.id) }))
);

/** Grant or stop an add-on for one account, whatever its plan offers. */
router.put(
  "/companies/:id/addons/:code",
  writeLimiter,
  requirePermission("companies.edit", "finance.plans"),
  validate({ body: mutations.accountAddonSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.setAccountAddon({ identifier: req.params.id, code: req.params.code, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: req.body.enabled ? "account.addon_enabled" : "account.addon_disabled", subjectType: "account", subjectLabel: req.params.id, changes: req.body, metadata: { addon: req.params.code } });
    return res.json({ data: result });
  })
);

router.patch(
  "/individuals/:id",
  writeLimiter,
  requirePermission("individuals.edit"),
  validate({ body: mutations.individualProfileSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.updateIndividualProfile({ identifier: req.params.id, payload: req.body });
    await auditFromRequest(req, { action: "individual.updated", subjectType: "user", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.post(
  "/agents",
  writeLimiter,
  requirePermission("agents.create"),
  validate({ body: mutations.agentSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertAgent({ identifier: null, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "agent.created", subjectType: "agent", subjectLabel: result.id, changes: req.body });
    return res.status(201).json(detailResponse(result));
  })
);

router.patch(
  "/agents/:id",
  writeLimiter,
  requirePermission("agents.edit"),
  validate({ body: mutations.agentSchema.partial().extend({ firstName: z.string().trim().min(1).max(120), lastName: z.string().trim().min(1).max(120) }) }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertAgent({ identifier: req.params.id, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "agent.updated", subjectType: "agent", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.patch(
  "/individuals/:id/verification",
  writeLimiter,
  requirePermission("individuals.verify"),
  validate({ body: mutations.verificationDecisionSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.decideVerification({
      subjectType: "account",
      identifier: req.params.id,
      ...req.body,
      userId: req.auth.user.id,
    });
    await auditFromRequest(req, { action: `account.verification_${req.body.decision}`, subjectType: "account", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/agents",
  requirePermission("agents.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await catalog.listAdminAgents(params(req))))
);

router.get(
  "/agents/:id",
  requirePermission("agents.view"),
  asyncHandler(async (req, res) => {
    const agent = await catalog.getAdminAgent(req.params.id);
    if (!agent) throw AppError.notFound("That agent was not found.");
    return res.json(detailResponse(agent));
  })
);

router.patch(
  "/agents/:id/status",
  writeLimiter,
  requirePermission("agents.edit"),
  validate({ body: mutations.accountStateSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.setAgentState({ identifier: req.params.id, ...req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "agent.status_changed", subjectType: "agent", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/owner-listings",
  requirePermission("listings.view"),
  validate({ query: listQuery.extend({ ownerType: z.string().max(20).optional(), ownerId: z.string().max(64).optional() }).partial() }),
  asyncHandler(async (req, res) => {
    const { ownerType, ownerId } = params(req);
    if (!ownerId) throw AppError.badRequest("An owner is required.");
    return res.json(await catalog.listOwnerListings({ ownerType: ownerType || "company", ownerId, ...params(req) }));
  })
);

router.get(
  "/business-activity",
  requirePermission("companies.view", "individuals.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) =>
    res.json({ data: await catalog.listBusinessActivity({ organizationId: params(req).organizationId, limit: params(req).pageSize }) })
  )
);

router.get(
  "/packages",
  requirePermission("finance.view"),
  requireMenu("billing:plans:plans:view"),
  asyncHandler(async (req, res) => res.json({ data: await catalog.listAdminPackages() }))
);

// The plan management screen — every currency's price, active or not. `/packages`
// above stays as-is: it's the AED-only shape the "Change Package" pickers use.
router.get(
  "/plans",
  requirePermission("finance.view"),
  requireMenu("billing:plans:plans:view"),
  asyncHandler(async (req, res) => res.json({ data: await catalog.listAdminPlans() }))
);

router.get(
  "/plans/:id",
  requirePermission("finance.view"),
  requireMenu("billing:plans:plans:view"),
  asyncHandler(async (req, res) => {
    const plan = await catalog.getAdminPlan(req.params.id);
    if (!plan) throw AppError.notFound("That plan was not found.");
    return res.json(detailResponse(plan));
  })
);

router.post(
  "/plans",
  writeLimiter,
  requirePermission("finance.plans"),
  requireMenu("billing:plans:plans:edit"),
  validate({ body: mutations.planSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertPlan({ identifier: null, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "plan.created", subjectType: "plan", subjectLabel: req.body.name });
    return res.status(201).json(detailResponse(result));
  })
);

router.patch(
  "/plans/:id",
  writeLimiter,
  requirePermission("finance.plans"),
  requireMenu("billing:plans:plans:edit"),
  validate({ body: mutations.planSchema.partial() }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertPlan({ identifier: req.params.id, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "plan.updated", subjectType: "plan", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

/* -------------------------------------------------------------------------- */
/* Locations and categories                                                    */
/* -------------------------------------------------------------------------- */

// The URL segment for each tier. Naive pluralisation gets "countrys" and
// "communitys" wrong, so the mapping is written out.
const TIERS = [
  { tier: "country", path: "countries" },
  { tier: "state", path: "states" },
  { tier: "city", path: "cities" },
  { tier: "community", path: "communities" },
  { tier: "subCommunity", path: "sub-communities" },
];

/**
 * The option lists behind the table header filters (statuses, types, categories…), by set name:
 * `?sets=report.status,report.priority` → `{ data: { "report.status": [{ value, label }], … } }`.
 * Read from the database's own definitions (see modules/options); the frontend keeps none.
 */
router.get(
  "/options",
  requirePermission("listings.view", "companies.view", "individuals.view", "leads.view", "locations.view", "api.view", "reports.view", "users.view"),
  validate({ query: z.object({ sets: z.string().trim().min(1).max(2000) }) }),
  asyncHandler(async (req, res) => res.json({ data: await loadOptionSets(optionNames(q(req).sets, 80), "admin") }))
);

/**
 * Options for the table header filters' search-as-you-type dropdowns (locations with their path,
 * owners and companies with logos, agents, brands, admin users). Any admin who can open a list
 * that uses one may search it.
 */
router.get(
  "/lookup/:kind",
  requirePermission("listings.view", "companies.view", "individuals.view", "leads.view", "locations.view", "api.view", "reports.view", "users.view"),
  validate({
    params: z.object({ kind: z.enum(LOOKUP_KINDS) }),
    query: z.object({
      q: z.string().trim().max(100).optional(),
      ids: z.string().trim().max(4000).optional(),
      types: z.string().trim().max(100).optional(),
      kinds: z.string().trim().max(200).optional(),
      category: z.string().trim().max(60).optional(),
    }),
  }),
  asyncHandler(async (req, res) => res.json({ data: await lookupOptions(req.params.kind, params(req)) }))
);

for (const { tier, path } of TIERS) {
  router.get(
    `/locations/${path}`,
    requirePermission("locations.view"),
    validate({ query: listQuery }),
    asyncHandler(async (req, res) => res.json(await catalog.listAdminLocations({ tier, ...params(req) })))
  );
}

/* Manage → Locations → Country groups (0092): nearby countries for the homepage hero. */
const groupIdParam = z.object({ id: z.coerce.number().int().positive() });

router.get(
  "/country-groups",
  requirePermission("locations.view"),
  requireMenu("manage:locations:country-groups:view"),
  asyncHandler(async (req, res) => res.json(detailResponse(await countryGroups.listCountryGroups())))
);

router.post(
  "/country-groups",
  writeLimiter,
  requirePermission("locations.create"),
  requireMenu("manage:locations:country-groups:create"),
  validate({ body: countryGroups.countryGroupSchema }),
  asyncHandler(async (req, res) => {
    const result = await countryGroups.saveCountryGroup(null, req.body);
    await auditFromRequest(req, { action: "country_group.created", subjectType: "country_group", subjectLabel: req.body.name, changes: req.body });
    return res.status(201).json(detailResponse(result));
  })
);

router.patch(
  "/country-groups/:id",
  writeLimiter,
  requirePermission("locations.edit"),
  requireMenu("manage:locations:country-groups:edit"),
  validate({ params: groupIdParam, body: countryGroups.countryGroupSchema }),
  asyncHandler(async (req, res) => {
    const result = await countryGroups.saveCountryGroup(Number(req.params.id), req.body);
    await auditFromRequest(req, { action: "country_group.updated", subjectType: "country_group", subjectLabel: req.body.name, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.delete(
  "/country-groups/:id",
  writeLimiter,
  requirePermission("locations.delete"),
  requireMenu("manage:locations:country-groups:delete"),
  validate({ params: groupIdParam }),
  asyncHandler(async (req, res) => {
    const result = await countryGroups.deleteCountryGroup(Number(req.params.id));
    await auditFromRequest(req, { action: "country_group.deleted", subjectType: "country_group", subjectLabel: String(req.params.id) });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/locations/hierarchy-options",
  requirePermission("locations.view"),
  validate({ query: listQuery.extend({ countryId: z.string().max(64).optional(), stateId: z.string().max(64).optional(), cityId: z.string().max(64).optional(), communityId: z.string().max(64).optional() }).partial() }),
  asyncHandler(async (req, res) => res.json(detailResponse(await catalog.locationHierarchyOptions(params(req)))))
);

router.get(
  "/locations/:id",
  requirePermission("locations.view"),
  requireLocationMenu("view"),
  asyncHandler(async (req, res) => {
    const location = await catalog.getAdminLocation(req.params.id);
    if (!location) throw AppError.notFound("That location was not found.");
    return res.json(detailResponse(location));
  })
);

router.post(
  "/locations",
  writeLimiter,
  requirePermission("locations.create"),
  validate({ body: mutations.locationSchema }),
  requireLocationMenu("create"),
  asyncHandler(async (req, res) => {
    const result = await mutations.createLocation({ payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "location.created", subjectType: "location", subjectLabel: req.body.name, changes: req.body });
    return res.status(201).json(detailResponse(result));
  })
);

router.patch(
  "/locations/:id",
  writeLimiter,
  requirePermission("locations.edit"),
  validate({ body: mutations.locationSchema.partial() }),
  requireLocationMenu("edit"),
  asyncHandler(async (req, res) => {
    const result = await mutations.updateLocation({ identifier: req.params.id, payload: req.body });
    await auditFromRequest(req, { action: "location.updated", subjectType: "location", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.delete(
  "/locations/:id",
  writeLimiter,
  requirePermission("locations.delete"),
  requireLocationMenu("delete"),
  asyncHandler(async (req, res) => {
    const result = await mutations.archiveLocation({ identifier: req.params.id });
    await auditFromRequest(req, { action: "location.archived", subjectType: "location", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/categories",
  requirePermission("taxonomy.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await catalog.listAdminCategories(params(req))))
);

router.get(
  "/categories/:id",
  requirePermission("taxonomy.view"),
  asyncHandler(async (req, res) => {
    const category = await catalog.getAdminCategory(req.params.id);
    if (!category) throw AppError.notFound("That category was not found.");
    return res.json(detailResponse(category));
  })
);

router.post(
  "/categories",
  writeLimiter,
  requirePermission("taxonomy.create"),
  validate({ body: mutations.categorySchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertCategory({ identifier: null, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "category.created", subjectType: "category", subjectLabel: req.body.name });
    return res.status(201).json(detailResponse(result));
  })
);

router.patch(
  "/categories/:id",
  writeLimiter,
  requirePermission("taxonomy.edit"),
  validate({ body: mutations.categorySchema.partial() }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertCategory({ identifier: req.params.id, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "category.updated", subjectType: "category", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

/* -------------------------------------------------------------------------- */
/* CRM                                                                         */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* Brands and models                                                           */
/* -------------------------------------------------------------------------- */

router.post(
  "/brands",
  writeLimiter,
  requirePermission("taxonomy.create"),
  validate({ body: mutations.brandSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertBrand({ identifier: null, payload: req.body });
    await auditFromRequest(req, { action: "brand.created", subjectType: "brand", subjectLabel: req.body.name, changes: req.body });
    return res.status(201).json(detailResponse(result));
  })
);

router.patch(
  "/brands/:id",
  writeLimiter,
  requirePermission("taxonomy.edit"),
  validate({ body: mutations.brandSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertBrand({ identifier: req.params.id, payload: req.body });
    await auditFromRequest(req, { action: "brand.updated", subjectType: "brand", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.delete(
  "/brands/:id",
  writeLimiter,
  requirePermission("taxonomy.delete"),
  asyncHandler(async (req, res) => {
    const result = await mutations.archiveBrand({ identifier: req.params.id });
    await auditFromRequest(req, { action: "brand.archived", subjectType: "brand", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

router.post(
  "/brand-models",
  writeLimiter,
  requirePermission("taxonomy.create"),
  validate({ body: mutations.brandModelSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertBrandModel({ identifier: null, payload: req.body });
    await auditFromRequest(req, { action: "brand_model.created", subjectType: "brand_model", subjectLabel: req.body.name, changes: req.body });
    return res.status(201).json(detailResponse(result));
  })
);

router.patch(
  "/brand-models/:id",
  writeLimiter,
  requirePermission("taxonomy.edit"),
  validate({ body: mutations.brandModelSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertBrandModel({ identifier: req.params.id, payload: req.body });
    await auditFromRequest(req, { action: "brand_model.updated", subjectType: "brand_model", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.delete(
  "/brand-models/:id",
  writeLimiter,
  requirePermission("taxonomy.delete"),
  asyncHandler(async (req, res) => {
    const result = await mutations.archiveBrandModel({ identifier: req.params.id });
    await auditFromRequest(req, { action: "brand_model.archived", subjectType: "brand_model", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/leads",
  requirePermission("leads.view"),
  requireCategoryListMenu("leads:leads:view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await crm.listAdminLeads(params(req))))
);

router.get(
  "/leads/:id",
  requirePermission("leads.view"),
  requireLeadMenu("view"),
  asyncHandler(async (req, res) => {
    const lead = await crm.getAdminLead(req.params.id);
    if (!lead) throw AppError.notFound("That lead was not found.");
    return res.json(detailResponse(lead));
  })
);

router.get(
  "/leads/:id/documents/:documentId",
  requirePermission("leads.view"),
  requireLeadMenu("view"),
  asyncHandler(async (req, res) => {
    const leadId = await crm.adminLeadId(req.params.id);
    if (!leadId) throw AppError.notFound("That lead was not found.");
    return sendLeadDocument(res, await documentFile(leadId, req.params.documentId));
  })
);

router.patch(
  "/leads/:id",
  writeLimiter,
  requirePermission("leads.edit", "leads.assign"),
  // Changing the agent is Assign; anything else is Edit; a change to both needs both.
  requireLeadMenu((req) => {
    const fields = Object.keys(req.body ?? {});
    const assigning = fields.includes("ownerAgentId");
    const editing = fields.some((field) => field !== "ownerAgentId");
    return [...(editing || !assigning ? ["edit"] : []), ...(assigning ? ["assign"] : [])];
  }),
  validate({ body: mutations.leadUpdateSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.updateAdminLead({ identifier: req.params.id, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "lead.updated", subjectType: "lead", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/contacts",
  requirePermission("inquiries.view"),
  requireCategoryListMenu("contacts:contacts:view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await crm.listAdminContacts(params(req))))
);

/** Add / Edit Contact (admin.contacts.js); the list was read-only, so both drawers could not save. */
router.post(
  "/contacts",
  writeLimiter,
  requirePermission("leads.create"),
  requireContactMenu("create"),
  validate({ body: contactWriteSchema }),
  asyncHandler(async (req, res) => {
    const result = await createAdminContact({ payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "contact.created", subjectType: "contact", subjectLabel: result.id, changes: req.body });
    return res.status(201).json(detailResponse(result));
  })
);

router.patch(
  "/contacts/:id",
  writeLimiter,
  requirePermission("leads.edit"),
  requireContactMenu("edit"),
  validate({ body: contactWriteSchema.partial().omit({ companyId: true }) }),
  asyncHandler(async (req, res) => {
    const result = await updateAdminContact({ identifier: req.params.id, payload: req.body });
    await auditFromRequest(req, { action: "contact.updated", subjectType: "contact", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.delete(
  "/contacts/:id",
  writeLimiter,
  requirePermission("leads.delete"),
  requireContactMenu("delete"),
  asyncHandler(async (req, res) => {
    const result = await archiveAdminContact({ identifier: req.params.id });
    await auditFromRequest(req, { action: "contact.archived", subjectType: "contact", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/contacts/:id",
  requirePermission("inquiries.view"),
  requireContactMenu("view"),
  asyncHandler(async (req, res) => {
    const contact = await crm.getAdminContact(req.params.id);
    if (!contact) throw AppError.notFound("That contact was not found.");
    return res.json(detailResponse(contact));
  })
);

/* -------------------------------------------------------------------------- */
/* Content                                                                     */
/* -------------------------------------------------------------------------- */

router.get(
  "/articles",
  requirePermission("content.view"),
  // The Blog's own permissions; the placeholder Pages screen shares the content codes.
  requireMenu("marketing:blog:articles:view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await content.listAdminArticles(params(req))))
);

router.get(
  "/articles/options",
  requirePermission("content.view"),
  // The Blog's own permissions; the placeholder Pages screen shares the content codes.
  requireMenu("marketing:blog:articles:view"),
  asyncHandler(async (req, res) => res.json(detailResponse(await content.adminArticleOptions())))
);

router.get(
  "/articles/:id",
  requirePermission("content.view"),
  // The Blog's own permissions; the placeholder Pages screen shares the content codes.
  requireMenu("marketing:blog:articles:view"),
  asyncHandler(async (req, res) => {
    const article = await content.getAdminArticle(req.params.id);
    if (!article) throw AppError.notFound("That article was not found.");
    return res.json(detailResponse(article));
  })
);

router.post(
  "/articles",
  writeLimiter,
  requirePermission("content.create"),
  requireMenu("marketing:blog:articles:create"),
  validate({ body: mutations.articleSchema }),
  asyncHandler(async (req, res) => {
    // Publishing is a separate permission from authoring.
    if (req.body.status === "published" && !holdsMenu(req, "marketing:blog:articles:publish")) {
      throw AppError.forbidden("You can create drafts but not publish them.");
    }
    const result = await mutations.createArticle({ payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "article.created", subjectType: "post", subjectLabel: req.body.title });
    return res.status(201).json(detailResponse(result));
  })
);

router.patch(
  "/articles/:id",
  writeLimiter,
  requirePermission("content.edit"),
  requireMenu("marketing:blog:articles:edit"),
  validate({ body: mutations.articleSchema.partial() }),
  asyncHandler(async (req, res) => {
    if (req.body.status === "published" && !holdsMenu(req, "marketing:blog:articles:publish")) {
      throw AppError.forbidden("You can edit drafts but not publish them.");
    }
    const result = await mutations.updateArticle({ identifier: req.params.id, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "article.updated", subjectType: "post", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.patch(
  "/articles/:id/status",
  writeLimiter,
  // Archiving is the Archive key; back to draft is Unpublish or Restore (Publish or Archive);
  // everything else is Publish.
  requireMenu((req) => req.body?.status === "archived"
    ? "marketing:blog:articles:archive"
    : req.body?.status === "draft"
    ? ["marketing:blog:articles:publish", "marketing:blog:articles:archive"]
    : "marketing:blog:articles:publish"),
  validate({ body: z.object({ status: z.enum(["draft", "in_review", "scheduled", "published", "archived"]) }) }),
  asyncHandler(async (req, res) => {
    const result = await mutations.setArticleStatus({ identifier: req.params.id, status: req.body.status, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "article.status_changed", subjectType: "post", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.delete(
  "/articles/:id",
  writeLimiter,
  requirePermission("content.delete"),
  requireMenu("marketing:blog:articles:archive"),
  asyncHandler(async (req, res) => {
    const result = await mutations.deleteArticle({ identifier: req.params.id });
    await auditFromRequest(req, { action: "article.archived", subjectType: "post", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/media",
  requirePermission("media.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await content.listAdminMedia(params(req))))
);

router.get(
  "/media/options",
  requirePermission("media.view"),
  asyncHandler(async (req, res) => res.json(detailResponse(await content.adminMediaOptions())))
);

router.get(
  "/media/:id",
  requirePermission("media.view"),
  asyncHandler(async (req, res) => {
    const media = await content.getAdminMedia(req.params.id);
    if (!media) throw AppError.notFound("That media item was not found.");
    return res.json(detailResponse(media));
  })
);

router.patch(
  "/media/:id",
  writeLimiter,
  requirePermission("media.edit"),
  validate({ body: mutations.mediaUpdateSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.updateMediaAsset({ identifier: req.params.id, payload: req.body });
    await auditFromRequest(req, { action: "media.updated", subjectType: "media_asset", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.delete(
  "/media/:id",
  writeLimiter,
  requirePermission("media.delete"),
  asyncHandler(async (req, res) => {
    const result = await mutations.archiveMediaAsset({ identifier: req.params.id });
    await auditFromRequest(req, { action: "media.archived", subjectType: "media_asset", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

/* -------------------------------------------------------------------------- */
/* Reviews and reports                                                         */
/* -------------------------------------------------------------------------- */

router.get(
  "/reviews",
  requirePermission("reviews.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await content.listAdminReviews(params(req))))
);

router.get(
  "/reviews/:id",
  requirePermission("reviews.view"),
  asyncHandler(async (req, res) => {
    const review = await content.getAdminReview(req.params.id);
    if (!review) throw AppError.notFound("That review was not found.");
    return res.json(detailResponse(review));
  })
);

router.get(
  "/reviews/:id/reviewer-history",
  requirePermission("moderation.view"),
  asyncHandler(async (req, res) => {
    const review = await content.getAdminReview(req.params.id);
    if (!review) throw AppError.notFound("That review was not found.");
    return res.json({
      data: await content.adminReviewerHistory(review.reviewerId, { name: review.reviewerName, email: review.reviewerEmail }),
    });
  })
);

router.patch(
  "/reviews/:id/moderation",
  writeLimiter,
  requirePermission("reviews.moderate", "reviews.archive"),
  validate({ body: mutations.reviewModerationSchema }),
  requireMenu((req) => `manage:reviews:reviews:${REVIEW_ACTIONS[req.body.decision]}`),
  asyncHandler(async (req, res) => {
    const result = await mutations.moderateReview({ identifier: req.params.id, ...req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: `review.${req.body.decision}`, subjectType: "review", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.delete(
  "/reviews/:id",
  writeLimiter,
  requirePermission("reviews.delete"),
  asyncHandler(async (req, res) => {
    const result = await mutations.deleteReview({ identifier: req.params.id, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "review.deleted", subjectType: "review", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/reports",
  requirePermission("reports.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await content.listAdminReports(params(req))))
);

router.get(
  "/reports/:id",
  requirePermission("reports.view"),
  asyncHandler(async (req, res) => {
    const report = await content.getAdminReport(req.params.id);
    if (!report) throw AppError.notFound("That report was not found.");
    return res.json(detailResponse(report));
  })
);

router.patch(
  "/reports/:id",
  writeLimiter,
  // One endpoint for every report action, so each action is checked by its own key: assigning
  // is Assign, a note is Edit, and a status change (triage, resolve, dismiss…) is Resolve.
  requireMenu((req) => REPORT_ACTION_KEYS[req.body?.action] ?? "manage:reports:reports:resolve"),
  validate({ body: mutations.reportActionSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.actOnReport({ identifier: req.params.id, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: `report.${req.body.action}`, subjectType: "report", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

/* -------------------------------------------------------------------------- */
/* Settings                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Launch controls (0089): the website's Coming soon mode and each category's availability.
 * One endpoint for both, so the Categories and General Settings screens write the same thing.
 */
router.get(
  "/launch",
  requirePermission("settings.view", "taxonomy.view"),
  asyncHandler(async (req, res) => res.json(detailResponse(await readSiteStatus())))
);

const launchSchema = z.object({
  mode: z.enum(SITE_MODES).optional(),
  categories: z.record(z.string().max(60), z.enum(CATEGORY_AVAILABILITY)).optional(),
});

router.patch(
  "/launch",
  writeLimiter,
  requirePermission("settings.edit"),
  requireMenu("settings:general:general:edit"),
  validate({ body: launchSchema }),
  asyncHandler(async (req, res) => {
    const { mode, categories = {} } = req.body;
    if (mode) {
      await execute(
        "UPDATE settings SET value = ?, updated_by = ? WHERE group_key = 'general' AND setting_key = 'site_mode'",
        [mode, req.auth.user.id]
      );
    }
    for (const [code, availability] of Object.entries(categories)) {
      const definition = resolveCategory(code);
      if (!definition) throw AppError.validation("Some information is invalid.", { categories: `Unknown category: ${code}.` });
      await execute("UPDATE categories SET availability = ? WHERE id = ? AND parent_id IS NULL", [availability, definition.rootId]);
    }
    await auditFromRequest(req, { action: "settings.updated", subjectType: "settings", subjectLabel: "launch", changes: req.body });
    return res.json(detailResponse(await readSiteStatus()));
  })
);

/**
 * The admin General Settings screen owns a nested document; the flat
 * `general.*` rows the public site reads are mirrored from it on save.
 */
router.get(
  "/settings/general",
  requirePermission("settings.view"),
  // Settings → General's own permissions; Payment Settings shares the settings codes.
  requireMenu("settings:general:general:view"),
  asyncHandler(async (req, res) => {
    const [document, flat] = await Promise.all([
      settings.getSettingsDocument("admin_general"),
      settings.getSettings("general"),
    ]);
    return res.json(detailResponse({ ...document.document, _flat: flat.values, _meta: document.meta }));
  })
);

router.get(
  "/settings/general/options",
  requirePermission("settings.view"),
  requireMenu("settings:general:general:view"),
  asyncHandler(async (req, res) => res.json(detailResponse(await settings.generalSettingsOptions())))
);

router.patch(
  "/settings/general",
  writeLimiter,
  requirePermission("settings.edit"),
  // Settings → General's own permissions; Payment Settings shares the settings codes.
  requireMenu("settings:general:general:edit"),
  validate({ body: z.record(z.string().max(120), z.unknown()) }),
  asyncHandler(async (req, res) => {
    const result = await settings.updateSettingsDocument({
      groupKey: "admin_general",
      patch: req.body,
      userId: req.auth.user.id,
    });
    await auditFromRequest(req, {
      action: "settings.updated",
      subjectType: "settings",
      subjectLabel: "general",
      changes: Object.keys(result.applied),
    });
    const document = await settings.getSettingsDocument("admin_general");
    return res.json(detailResponse(document.document));
  })
);

router.get(
  "/settings/payment",
  requirePermission("settings.view", "finance.view"),
  requireMenu("billing:payment-settings:payment-settings:view"),
  asyncHandler(async (req, res) => {
    const [document, flat] = await Promise.all([
      settings.getSettingsDocument("admin_payment"),
      settings.getSettings("payment"),
    ]);
    // `_flat` carries the provider credential status only — `{ configured, hint }`,
    // never a secret value.
    return res.json(detailResponse({ ...document.document, _flat: flat.values, _meta: document.meta }));
  })
);

router.get(
  "/settings/payment/options",
  requirePermission("settings.view", "finance.view"),
  requireMenu("billing:payment-settings:payment-settings:view"),
  asyncHandler(async (req, res) => res.json(detailResponse(await settings.paymentSettingsOptions())))
);

router.patch(
  "/settings/payment",
  writeLimiter,
  requirePermission("settings.manage"),
  requireMenu("billing:payment-settings:payment-settings:edit"),
  // SEC-IAM-011: high-risk, so the session must have re-proved itself recently.
  requireStepUp(),
  validate({ body: z.record(z.string().max(120), z.unknown()) }),
  asyncHandler(async (req, res) => {
    // Credential fields go to the flat `payment` group, which encrypts them;
    // everything else is a section of the admin document.
    const { credentials = {}, ...sections } = req.body;
    if (Object.keys(credentials).length) {
      await settings.updateSettings({ groupKey: "payment", patch: credentials, userId: req.auth.user.id });
    }
    const result = await settings.updateSettingsDocument({
      groupKey: "admin_payment",
      patch: sections,
      userId: req.auth.user.id,
    });
    // The audit records which keys changed, never a secret value.
    await auditFromRequest(req, {
      action: "settings.updated",
      subjectType: "settings",
      subjectLabel: "payment",
      changes: [...Object.keys(result.applied), ...Object.keys(credentials).map((key) => `${key}:[updated]`)],
    });
    const [document, flat] = await Promise.all([
      settings.getSettingsDocument("admin_payment"),
      settings.getSettings("payment"),
    ]);
    return res.json(detailResponse({ ...document.document, _flat: flat.values }));
  })
);

/**
 * "Clients must pay" (0084). Off: every client uses their package without paying, and no billing
 * warning reaches them. On: a package must be paid unless the client has free access.
 */
router.get(
  "/settings/payment/access",
  requirePermission("settings.view", "finance.view"),
  requireMenu("billing:payment-settings:payment-settings:view"),
  asyncHandler(async (req, res) => res.json(detailResponse(await packageAccessSummary())))
);

router.patch(
  "/settings/payment/access",
  writeLimiter,
  requirePermission("settings.manage", "finance.plans"),
  requireMenu("billing:payment-settings:payment-settings:edit"),
  validate({ body: z.object({ paymentsRequired: z.boolean() }) }),
  asyncHandler(async (req, res) => {
    await setPaymentsRequired(req.body.paymentsRequired, req.auth.user.id);
    await auditFromRequest(req, {
      action: "settings.updated",
      subjectType: "settings",
      subjectLabel: "payment",
      changes: { paymentsRequired: req.body.paymentsRequired },
    });
    return res.json(detailResponse(await packageAccessSummary()));
  })
);

for (const group of ["listings", "security", "seo"]) {
  router.get(
    `/settings/${group}`,
    requirePermission("settings.view"),
    requireMenu("settings:general:general:view"),
    asyncHandler(async (req, res) => res.json(detailResponse(await settings.getSettings(group))))
  );
  router.patch(
    `/settings/${group}`,
    writeLimiter,
    requirePermission("settings.manage"),
    // The secure settings (listings, security, SEO) are General → Secure settings.
    requireMenu("settings:general:general:secure"),
    validate({ body: z.record(z.string().max(120), z.unknown()) }),
    asyncHandler(async (req, res) => {
      const result = await settings.updateSettings({ groupKey: group, patch: req.body, userId: req.auth.user.id });
      await auditFromRequest(req, { action: "settings.updated", subjectType: "settings", subjectLabel: group, changes: result.applied });
      return res.json(detailResponse(result.settings));
    })
  );
}

/* -------------------------------------------------------------------------- */
/* Access management                                                           */
/* -------------------------------------------------------------------------- */

router.get(
  "/roles",
  requirePermission("roles.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await settings.listAdminRoles(params(req))))
);

router.get(
  "/roles/options",
  requirePermission("roles.view"),
  asyncHandler(async (req, res) => res.json(detailResponse(await settings.adminRoleOptions())))
);

router.get(
  "/permission-catalog",
  requirePermission("roles.view"),
  asyncHandler(async (req, res) => {
    // The catalogue is the database's, not the frontend's: the matrix is drawn from
    // `permissionMatrix` (domain x action) and the category selector from
    // `categoryScopeOptions`. Adding a permission is a migration, not a UI change.
    const options = await settings.adminRoleOptions();
    return res.json(
      detailResponse({
        databasePermissions: await allPermissionCodes(),
        adminPermissions: await allPermissionCodes(),
        permissionMatrix: options.permissionMatrix,
        categoryScopeOptions: options.categoryScopeOptions,
        // The role editor's tabs, pages and actions — the layout the server enforces.
        menuTabs: menuPermissionCatalog(),
      })
    );
  })
);

router.get(
  "/roles/:id",
  requirePermission("roles.view"),
  asyncHandler(async (req, res) => {
    const role = await settings.getAdminRole(req.params.id);
    if (!role) throw AppError.notFound("That role was not found.");
    return res.json(detailResponse(role));
  })
);

router.post(
  "/roles",
  writeLimiter,
  requirePermission("roles.create"),
  // SEC-IAM-011: high-risk, so the session must have re-proved itself recently.
  requireStepUp(),
  validate({ body: mutations.roleSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertRole({ identifier: null, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "role.created", subjectType: "role", subjectId: Number(result.id), subjectLabel: req.body.name });
    return res.status(201).json(detailResponse(result));
  })
);

router.patch(
  "/roles/:id",
  writeLimiter,
  requirePermission("roles.edit"),
  // SEC-IAM-011: high-risk, so the session must have re-proved itself recently.
  requireStepUp(),
  validate({ body: mutations.roleSchema.partial().extend({ name: z.string().trim().min(1).max(120) }) }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertRole({ identifier: req.params.id, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "role.updated", subjectType: "role", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.delete(
  "/roles/:id",
  writeLimiter,
  requirePermission("roles.delete"),
  // SEC-IAM-011: high-risk, so the session must have re-proved itself recently.
  requireStepUp(),
  asyncHandler(async (req, res) => {
    const result = await mutations.deleteRole({ identifier: req.params.id });
    await auditFromRequest(req, { action: "role.deleted", subjectType: "role", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

router.get(
  "/access-users",
  requirePermission("users.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await settings.listAdminAccessUsers(params(req))))
);

router.get(
  "/access-users/:id",
  requirePermission("users.view"),
  asyncHandler(async (req, res) => {
    const user = await settings.getAdminAccessUser(req.params.id);
    if (!user) throw AppError.notFound("That user was not found.");
    return res.json(detailResponse(user));
  })
);

router.post(
  "/access-users",
  writeLimiter,
  requirePermission("users.create"),
  // SEC-IAM-011: high-risk, so the session must have re-proved itself recently.
  requireStepUp(),
  validate({ body: mutations.internalUserSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertInternalUser({ identifier: null, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "internal_user.created", subjectType: "user", subjectLabel: req.body.email });
    // The new staff user has a password nobody knows; this email lets them choose one. Without it
    // they could not sign in until someone sent a password reset.
    const inviter = await queryOne("SELECT display_name FROM users WHERE id = ?", [req.auth.user.id]);
    await sendAccountSetupEmail({ userId: Number(result.userId), invitedBy: inviter?.display_name ?? null, ip: req.ip });
    return res.status(201).json(detailResponse(result));
  })
);

router.delete(
  "/access-users/:id",
  writeLimiter,
  requirePermission("accessManagement.manageUsers"),
  // Edit also unlocks this code (staff edits need it), so Delete is checked by its own key.
  requireMenu("access-management:users:users:delete"),
  // SEC-IAM-011: high-risk, so the session must have re-proved itself recently.
  requireStepUp(),
  asyncHandler(async (req, res) => {
    const result = await mutations.deleteInternalUser({ identifier: req.params.id, actorUserId: req.auth.user.id });
    await auditFromRequest(req, { action: "internal_user.deleted", subjectType: "user", subjectLabel: result.email });
    return res.json(detailResponse({ id: result.id, deleted: true }));
  })
);

router.patch(
  "/access-users/:id",
  writeLimiter,
  // Changing a staff account (and its role) is admin management, not a user-support action, so
  // it needs the access-management grant rather than `users.edit`, which Support holds (0072).
  requirePermission("accessManagement.manageUsers"),
  requireMenu("access-management:users:users:edit"),
  // SEC-IAM-011: high-risk, so the session must have re-proved itself recently.
  requireStepUp(),
  validate({ body: mutations.internalUserSchema.partial().extend({ firstName: z.string().trim().min(1).max(120), lastName: z.string().trim().min(1).max(120), email: z.string().trim().toLowerCase().email().max(255) }) }),
  asyncHandler(async (req, res) => {
    const result = await mutations.upsertInternalUser({ identifier: req.params.id, payload: req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "internal_user.updated", subjectType: "user", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

router.post(
  "/users/:id/reset-access",
  writeLimiter,
  requirePermission("users.suspend"),
  // SEC-IAM-011: high-risk, so the session must have re-proved itself recently.
  requireStepUp(),
  asyncHandler(async (req, res) => {
    const result = await mutations.resetUserAccess({ identifier: req.params.id, actorUserId: req.auth.user.id });
    await auditFromRequest(req, {
      action: "user.access_reset",
      subjectType: "user",
      subjectLabel: req.params.id,
      metadata: { sessionsRevoked: result.sessionsRevoked },
    });
    return res.json(detailResponse(result));
  })
);

router.patch(
  "/users/:id/status",
  writeLimiter,
  requirePermission("users.suspend"),
  // SEC-IAM-011: high-risk, so the session must have re-proved itself recently.
  requireStepUp(),
  validate({ body: mutations.accountStateSchema }),
  asyncHandler(async (req, res) => {
    const result = await mutations.setUserState({ identifier: req.params.id, ...req.body, userId: req.auth.user.id });
    await auditFromRequest(req, { action: "user.status_changed", subjectType: "user", subjectLabel: req.params.id, changes: req.body });
    return res.json(detailResponse(result));
  })
);

/** The caller's own resolved permissions, for the admin shell. */
router.get(
  "/me/permissions",
  asyncHandler(async (req, res) =>
    res.json(
      detailResponse({
        roles: req.auth.platform.roles,
        databasePermissions: [...req.auth.platform.permissions].sort(),
        permissions: toAdminPermissions([...req.auth.platform.permissions], { isSuperAdmin: req.auth.platform.isSuperAdmin }),
        isSuperAdmin: req.auth.platform.isSuperAdmin,
        // Every menu key the user holds: the sidebar and each page read these.
        menuPermissions: [...req.auth.platform.menuKeys].sort(),
      })
    )
  )
);

/* -------------------------------------------------------------------------- */
/* System logs                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The audit trail, queryable at last. Gated on `system.view` — the same permission that opens
 * system logs, because they answer the same kind of question.
 */
// System Logs → Activity: who did what, as a sentence, linked to the admin page it was about.
router.get(
  "/activity",
  requirePermission("system.view"),
  validate({
    query: z.object({
      q: z.string().trim().max(200).optional(),
      area: z.string().trim().max(60).optional(),
      from: z.string().trim().max(40).optional(),
      to: z.string().trim().max(40).optional(),
      page: z.coerce.number().int().min(1).max(5000).optional(),
      pageSize: z.coerce.number().int().min(1).max(200).optional(),
    }).partial(),
  }),
  asyncHandler(async (req, res) => {
    const { q, ...rest } = req.query;
    return res.json(await listActivity({ search: q || "", ...rest }));
  })
);

router.get(
  "/audit-events",
  requirePermission("system.view"),
  validate({
    query: z
      .object({
        actor: z.string().trim().max(120).optional(),
        action: z.string().trim().max(80).optional(),
        subjectType: z.string().trim().max(60).optional(),
        subjectId: z.string().trim().max(60).optional(),
        from: z.string().trim().max(40).optional(),
        to: z.string().trim().max(40).optional(),
        search: z.string().trim().max(200).optional(),
        page: z.coerce.number().int().min(1).max(5000).optional(),
        pageSize: z.coerce.number().int().min(1).max(200).optional(),
      })
      .partial(),
  }),
  asyncHandler(async (req, res) => res.json(await settings.searchAuditEvents(params(req))))
);

router.get(
  "/system-logs",
  requirePermission("system.view"),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => res.json(await settings.listAdminSystemLogs(params(req))))
);

router.get(
  "/system-logs/options",
  requirePermission("system.view"),
  asyncHandler(async (req, res) => res.json(detailResponse(await settings.adminSystemLogOptions())))
);

router.get(
  "/system-logs/:id",
  requirePermission("system.view"),
  asyncHandler(async (req, res) => {
    const log = await settings.getAdminSystemLog(req.params.id);
    if (!log) throw AppError.notFound("That log entry was not found.");
    return res.json(detailResponse(log));
  })
);

router.get(
  "/system-logs/:id/related",
  requirePermission("system.view"),
  asyncHandler(async (req, res) => res.json({ data: await settings.getRelatedSystemLogs(req.params.id) }))
);

export default router;
