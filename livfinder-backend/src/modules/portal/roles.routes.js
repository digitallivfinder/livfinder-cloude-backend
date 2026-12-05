import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../middleware/errors.js";
import { validate } from "../../middleware/validation.js";
import { writeLimiter } from "../../middleware/rateLimit.js";
import { requireAuth, requirePortal } from "../../middleware/auth.js";
import { detailResponse } from "../../utils/http.js";
import { auditFromRequest } from "../system/audit.service.js";
import { requireAccountId, requireOrganizationId } from "./authorization.js";
import * as roles from "./roles.service.js";

/**
 * Client portal Roles & Permissions (0091): the company's roles and who has which. Mounted under
 * /v1/portal. Every route needs a company (individual sellers have no team) and the Roles page
 * key for what it does.
 */
export const portalRolesRouter = Router();

const KEY = (action) => `organization:roles:roles:${action}`;
const scope = (req) => {
  requireOrganizationId(req);
  const membership = req.auth.activeMembership;
  return {
    accountId: requireAccountId(req),
    categories: membership.portalCategories ?? [],
    actorKeys: membership.portalKeys ?? new Set(),
  };
};

const roleBody = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  basedOn: z.string().trim().max(40).optional(),
  permissions: z.array(z.string().max(160)).max(1000),
});

portalRolesRouter.get(
  "/roles/catalog",
  requireAuth,
  requirePortal([KEY("view"), KEY("create"), KEY("edit")]),
  asyncHandler(async (req, res) => res.json(detailResponse(roles.catalog(scope(req).categories))))
);

portalRolesRouter.get(
  "/roles",
  requireAuth,
  requirePortal(KEY("view")),
  asyncHandler(async (req, res) => {
    const { accountId, categories } = scope(req);
    const [list, members] = await Promise.all([roles.listRoles({ accountId, categories }), roles.listMembers({ accountId })]);
    return res.json(detailResponse({ roles: list, members }));
  })
);

portalRolesRouter.get(
  "/roles/:id",
  requireAuth,
  requirePortal([KEY("view"), KEY("edit")]),
  asyncHandler(async (req, res) => {
    const { accountId, categories } = scope(req);
    return res.json(detailResponse(await roles.getRole({ accountId, categories, id: req.params.id })));
  })
);

portalRolesRouter.post(
  "/roles",
  writeLimiter,
  requireAuth,
  requirePortal(KEY("create")),
  validate({ body: roleBody }),
  asyncHandler(async (req, res) => {
    const role = await roles.createRole({ ...scope(req), userId: req.auth.user.id, payload: req.body });
    await auditFromRequest(req, { action: "portal_role.created", subjectType: "account_role", subjectLabel: role.name, changes: { permissions: role.permissions.length } });
    return res.status(201).json(detailResponse(role));
  })
);

portalRolesRouter.patch(
  "/roles/:id",
  writeLimiter,
  requireAuth,
  requirePortal(KEY("edit")),
  validate({ body: roleBody.partial() }),
  asyncHandler(async (req, res) => {
    const role = await roles.updateRole({ ...scope(req), userId: req.auth.user.id, id: req.params.id, payload: req.body });
    await auditFromRequest(req, { action: "portal_role.updated", subjectType: "account_role", subjectLabel: role.name, changes: { permissions: role.permissions.length } });
    return res.json(detailResponse(role));
  })
);

portalRolesRouter.delete(
  "/roles/:id",
  writeLimiter,
  requireAuth,
  requirePortal(KEY("delete")),
  asyncHandler(async (req, res) => {
    const result = await roles.deleteRole({ accountId: scope(req).accountId, id: req.params.id });
    await auditFromRequest(req, { action: "portal_role.deleted", subjectType: "account_role", subjectLabel: req.params.id });
    return res.json(detailResponse(result));
  })
);

portalRolesRouter.patch(
  "/roles/members/:memberId",
  writeLimiter,
  requireAuth,
  requirePortal(KEY("assign")),
  validate({ body: z.object({ roleId: z.string().trim().min(1).max(64) }) }),
  asyncHandler(async (req, res) => {
    const result = await roles.assignRole({ ...scope(req), actorUserId: req.auth.user.id, memberId: req.params.memberId, roleId: req.body.roleId });
    await auditFromRequest(req, { action: "portal_role.assigned", subjectType: "account_member", subjectLabel: result.memberId, changes: { roleId: result.roleId } });
    return res.json(detailResponse(result));
  })
);
