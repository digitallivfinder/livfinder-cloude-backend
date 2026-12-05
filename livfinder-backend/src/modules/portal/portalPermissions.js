import { CATEGORY_DEFINITIONS } from "../../utils/categories.js";

/**
 * Client portal permissions by sidebar menu — the one definition the API enforces and the role
 * editor draws (owner, 2026-12-05). It mirrors the admin's (modules/admin/menuPermissions.js):
 * one tab per sidebar menu (Main, each category, Engagement, Finance, Organization), one page per
 * sidebar page, rows and their actions. A category's pages are set per category:
 * `cars:listings:listings:edit` is not `yachts:listings:listings:edit`.
 *
 * `all` ("All records") widens a page from the member's own records — listings assigned to them,
 * leads and inquiries that are theirs — to the whole company.
 *
 * Every action names the old member flags it `unlocks` (`can_manage_listings`, …), so the checks
 * that read those flags keep working; routes that depend on the category or the action also
 * check the key itself (`holdsPortal`).
 *
 * Personal pages (My Enquiries, My Viewings, Favourites, Saved Searches, My Profile, the
 * settings) are every member's own and are not permissions.
 *
 * Keys are `<tab>:<page>:<row>:<action>`.
 */

export const PORTAL_LABELS = {
  view: "View",
  create: "Create",
  edit: "Edit",
  delete: "Delete",
  export: "Export",
  submit: "Submit for review",
  offline: "Take offline",
  sold: "Mark sold / rented",
  restore: "Restore",
  reply: "Reply",
  respond: "Respond",
  approve: "Approve",
  reject: "Reject",
  suspend: "Suspend",
  assign: "Assign roles",
  request: "Request",
  plan: "Change plan",
  addons: "Add-ons",
  pay: "Pay invoices",
  all: "All records",
};

const CATEGORY_ORDER = ["real-estate", "real-estate-developments", "cars", "yachts", "jets", "helicopters", "watches"];

const row = (id, label, actions) => ({ id, label, actions });
const page = (id, label, rows) => ({ id, label, rows });
const one = (id, label, actions) => page(id, label, [row(id, label, actions)]);

const LISTINGS = ["can_manage_listings"];
const LEADS = ["can_manage_leads"];

/**
 * The pages inside one category, each in detail: its dashboard; its listings (or developments)
 * with their photos and files, status actions and agent assignment; and its leads with their
 * notes and documents, viewings and assignment.
 */
function categoryPages(listingType) {
  const developments = listingType === "real-estate-developments";
  const noun = developments ? "Developments" : "Listings";
  return [
    one("dashboard", "Dashboard", { view: [], all: [] }),
    page("listings", noun, [
      row("listings", noun, developments
        ? { view: [], create: LISTINGS, edit: LISTINGS, all: [] }
        // Delete is Archive in the portal (DELETE /listings/:id archives).
        : { view: [], create: LISTINGS, edit: LISTINGS, delete: LISTINGS, export: [], all: [] }),
      row("media", developments ? "Photos, brochures and files" : "Photos, videos and documents", { edit: LISTINGS }),
      row("status", "Status", developments
        ? { submit: ["can_publish_listings"] }
        : { submit: ["can_publish_listings"], offline: LISTINGS, sold: LISTINGS, restore: LISTINGS }),
      ...(developments ? [] : [row("assign", "Assign agent", { edit: LISTINGS })]),
    ]),
    page("leads", "Leads", [
      row("leads", "Leads", { view: LEADS, create: LEADS, edit: LEADS, export: [], all: [] }),
      row("notes", "Notes and documents", { create: LEADS, delete: LEADS }),
      row("viewings", "Viewings", { create: LEADS }),
      row("assign", "Assign agent", { edit: LEADS }),
    ]),
  ];
}

const COMPANY_TABS = [
  {
    id: "main", label: "Main", category: null, pages: [
      one("dashboard", "Dashboard", { view: [], all: [] }),
      one("messages", "Messages", { view: [], reply: [], all: [] }),
      one("all-listings", "All Listings", { view: [], export: [] }),
    ],
  },
  {
    id: "engagement", label: "Engagement", category: null, pages: [
      page("inquiries", "Inquiries", [
        row("inquiries", "Inquiries", { view: [], edit: [], all: [] }),
        // Opening an inquiry as a lead is the lead workspace, so it carries the leads flag.
        row("convert", "Open as lead", { create: LEADS }),
      ]),
      // Edit confirms, reschedules and completes; Delete cancels.
      one("bookings", "Viewings", { view: [], create: [], edit: [], delete: [], all: [] }),
      one("offers", "Offers", { view: [], respond: [], all: [] }),
      one("reviews", "Reviews", { view: [], approve: [], reject: [], reply: [] }),
    ],
  },
  {
    id: "finance", label: "Finance", category: null, pages: [
      one("payments", "Payments", { view: [], export: [] }),
      one("payouts", "Payouts", { view: ["can_manage_billing"] }),
      one("billing", "Billing & Plans", { view: ["can_manage_billing"], plan: ["can_manage_billing"], addons: ["can_manage_billing"], pay: ["can_manage_billing"] }),
    ],
  },
  {
    id: "organization", label: "Organization", category: null, pages: [
      one("profile", "Organization Profile", { view: [], edit: ["can_manage_organization"] }),
      page("team", "Agents / Team", [
        row("team", "Team members", { view: [], create: ["can_manage_members"], edit: ["can_manage_members"], suspend: ["can_manage_members"] }),
        row("invitations", "Invitations", { create: ["can_manage_members"], delete: ["can_manage_members"] }),
      ]),
      one("roles", "Roles & Permissions", { view: [], create: [], edit: [], delete: [], assign: [] }),
      one("categories", "Categories & Access", { view: [], request: [] }),
      page("integrations", "API & Integrations", [
        row("integrations", "Listing push and imports", { view: ["can_view_integrations"] }),
        row("api-keys", "API keys", { create: ["can_view_integrations"], edit: ["can_view_integrations"], delete: ["can_view_integrations"] }),
        row("webhooks", "Lead webhooks", { create: ["can_view_integrations"], edit: ["can_view_integrations"], delete: ["can_view_integrations"] }),
        row("lead-feeds", "Lead feeds and export", { create: ["can_view_integrations"], delete: ["can_view_integrations"], export: ["can_view_integrations"] }),
      ]),
    ],
  },
];

/** Every category in sidebar order, whether or not a company has it. */
const CATEGORIES = CATEGORY_ORDER.map((type) => CATEGORY_DEFINITIONS.find((definition) => definition.listingType === type)).filter(Boolean);

/**
 * The layout as tabs, with keys and labels. `categories` limits the category tabs to the
 * company's own (listing types); null means every category.
 */
export function portalPermissionCatalog(categories = null) {
  const allowed = categories ? new Set(categories) : null;
  const categoryTabs = CATEGORIES
    .filter((definition) => !allowed || allowed.has(definition.listingType))
    .map((definition) => ({ id: definition.listingType, label: definition.label, category: definition.listingType, pages: categoryPages(definition.listingType) }));
  const [main, ...rest] = COMPANY_TABS;
  return [main, ...categoryTabs, ...rest].map((tab) => ({
    id: tab.id,
    label: tab.label,
    category: tab.category,
    pages: tab.pages.map((entry) => ({
      id: entry.id,
      label: entry.label,
      rows: entry.rows.map((r) => ({
        id: r.id,
        label: r.label,
        actions: Object.entries(r.actions).map(([action, unlocks]) => ({
          action,
          label: PORTAL_LABELS[action] ?? action,
          key: `${tab.id}:${entry.id}:${r.id}:${action}`,
          unlocks,
        })),
      })),
    })),
  }));
}

const actionsOf = (catalog) => catalog.flatMap((tab) => tab.pages.flatMap((entry) => entry.rows.flatMap((r) => r.actions)));

/** Every key in the layout, for these categories (null: every category). */
export function allPortalKeys(categories = null) {
  return actionsOf(portalPermissionCatalog(categories)).map((entry) => entry.key);
}

const FULL_CATALOG_KEYS = new Set(allPortalKeys());
export const isPortalKey = (key) => FULL_CATALOG_KEYS.has(key);

/** The old member flags a set of keys amounts to, as account_members columns (0/1). */
export const MEMBER_FLAGS = [
  "can_manage_organization", "can_manage_members", "can_manage_listings", "can_publish_listings",
  "can_manage_leads", "can_view_integrations", "can_manage_billing",
];
export function flagsFromKeys(keys) {
  const held = new Set(keys);
  const flags = Object.fromEntries(MEMBER_FLAGS.map((flag) => [flag, 0]));
  for (const entry of actionsOf(portalPermissionCatalog())) {
    if (!held.has(entry.key)) continue;
    for (const flag of entry.unlocks) flags[flag] = 1;
  }
  return flags;
}

/* -------------------------------------------------------------------------- */
/* Default roles                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The ready-made roles (owner, 2026-12-05: fixed and read only; a company duplicates them into
 * custom roles). Each is a rule over the layout, so it covers whatever categories the company has.
 * `memberRole` is the account_members.role a member with this role is stored with.
 */
const isCategoryKey = (key) => CATEGORY_ORDER.includes(key.split(":")[0]);
const parts = (key) => { const [tab, pageId, rowId, action] = key.split(":"); return { tab, page: pageId, row: rowId, action }; };

export const DEFAULT_PORTAL_ROLES = [
  { code: "owner", name: "Owner", memberRole: "owner", locked: true, rule: () => true },
  {
    code: "admin", name: "Admin", memberRole: "manager", rule: () => true,
  },
  {
    code: "manager", name: "Manager", memberRole: "manager",
    // Everything in every category, the engagement pages and the team; no finance, no editing roles.
    rule: (key) => {
      const { tab, page: p, action } = parts(key);
      if (isCategoryKey(key) || tab === "main" || tab === "engagement") return true;
      if (tab === "organization") {
        if (p === "roles") return ["view", "assign"].includes(action);
        if (p === "integrations") return action === "view";
        return true;
      }
      return false;
    },
  },
  {
    code: "agent", name: "Agent", memberRole: "agent",
    // Own records only: no All records, no archive or export, no team management.
    rule: (key) => {
      const { tab, page: p, action } = parts(key);
      if (action === "all" || action === "delete" || action === "export") return false;
      if (isCategoryKey(key)) return parts(key).row !== "assign" && action !== "restore";
      if (tab === "main") return true;
      if (tab === "engagement") return p === "reviews" ? action === "view" : action !== "delete";
      if (tab === "organization") return ["profile", "team"].includes(p) && action === "view";
      return false;
    },
  },
  {
    code: "finance", name: "Finance", memberRole: "accountant",
    rule: (key) => {
      const { tab, page: p, action } = parts(key);
      return tab === "finance" || (tab === "main" && p === "dashboard" && action === "view");
    },
  },
  {
    code: "viewer", name: "Viewer", memberRole: "viewer",
    // View every page with records company-wide, change nothing; finance, roles and integrations stay closed.
    rule: (key) => {
      const { tab, page: p, action } = parts(key);
      if (tab === "finance") return false;
      if (tab === "organization" && ["roles", "integrations"].includes(p)) return false;
      return action === "view" || action === "all";
    },
  },
  {
    code: "api_developer", name: "API Developer", memberRole: "viewer",
    rule: (key) => {
      const { tab, page: p } = parts(key);
      return (tab === "organization" && p === "integrations") || key === "main:dashboard:dashboard:view";
    },
  },
];

export const defaultRole = (code) => DEFAULT_PORTAL_ROLES.find((role) => role.code === code) || null;

/** The default role a member stored before 0091 has, from account_members.role. */
export function defaultRoleForMemberRole(memberRole) {
  return { owner: "owner", manager: "manager", agent: "agent", viewer: "viewer", accountant: "finance" }[memberRole] ?? "viewer";
}

/** A default role's keys over the company's categories. */
export function defaultRoleKeys(code, categories = null) {
  const role = defaultRole(code);
  if (!role) return [];
  return allPortalKeys(categories).filter((key) => role.rule(key));
}

/**
 * A member's keys. `customKeys` is a custom role's stored keys (or null for a default role);
 * keys for a category the company no longer has stop applying.
 */
export function memberPortalKeys({ roleCode, customKeys = null, categories = null }) {
  if (customKeys) {
    const available = new Set(allPortalKeys(categories));
    return customKeys.filter((key) => available.has(key));
  }
  return defaultRoleKeys(roleCode, categories);
}

/**
 * The View that every other action on a row needs, added in: ticking Edit ticks View, the same
 * rule the role editor follows.
 */
export function withViews(keys) {
  const out = new Set(keys);
  for (const key of keys) {
    const { tab, page: p, row: r } = parts(key);
    // The row's own View, or — for a row without one (Photos, Status…) — its page's.
    const own = `${tab}:${p}:${r}:view`;
    const main = `${tab}:${p}:${p}:view`;
    if (FULL_CATALOG_KEYS.has(own)) out.add(own);
    else if (FULL_CATALOG_KEYS.has(main)) out.add(main);
  }
  return [...out];
}

export const PORTAL_CATEGORY_TYPES = CATEGORY_ORDER;
