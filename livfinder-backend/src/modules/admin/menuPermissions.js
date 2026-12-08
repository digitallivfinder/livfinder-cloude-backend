import { CATEGORY_DEFINITIONS } from "../../utils/categories.js";

/**
 * Admin permissions by sidebar menu — the one definition the server enforces and the role editor
 * draws (owner, 2026-12-05).
 *
 * One tab per sidebar menu (Dashboard, each category, Manage, Billing, …), one page per sidebar
 * page, rows for what the page holds, and each row's actions. A category's pages are set per
 * category: `cars:listings:listings:edit` is not `yachts:listings:listings:edit`.
 *
 * Every action names the route permissions it `unlocks` — the `<domain>.<action>` codes the API
 * routes check with `requirePermission`. Routes that two pages share, or that depend on the
 * category, also check the action's own key (`hasMenuPermission`), so ticking Plans → View does
 * not open Payment Settings, and Cars → Listings → Edit does not edit a yacht.
 *
 * Keys are `<tab>:<page>:<row>:<action>`.
 */

const LABELS = {
  view: "View",
  create: "Create",
  edit: "Edit",
  delete: "Delete",
  archive: "Archive",
  feature: "Feature",
  export: "Export",
  approve: "Approve",
  reject: "Reject",
  assign: "Assign",
  publish: "Publish",
  resolve: "Resolve",
  reply: "Reply",
  manage: "Manage",
  upload: "Upload",
  refund: "Refund",
  payout: "Payout",
  verify: "Verify",
  suspend: "Suspend",
  impersonate: "Impersonate",
  send: "Send marketing",
  secure: "Secure settings",
};

/** The sidebar's category order (frontend navigation.js). */
const CATEGORY_ORDER = ["real-estate", "real-estate-developments", "cars", "yachts", "jets", "helicopters", "watches"];

/** `actions`: { action: [codes it unlocks] }, in the order the row shows them. */
const row = (id, label, actions) => ({ id, label, actions });
const page = (id, label, rows) => ({ id, label, rows });
const crud = (domain) => ({ view: [`${domain}.view`], create: [`${domain}.create`], edit: [`${domain}.edit`], delete: [`${domain}.delete`] });

function categoryPages(listingType) {
  if (listingType === "real-estate-developments") {
    return [
      page("dashboard", "Dashboard", [row("dashboard", "Dashboard", { view: ["listings.view"] })]),
      // Approvals are done on the Developments page, so they are a row of its zone.
      page("listings", "Developments", [
        row("developments", "Developments", crud("developments")),
        row("approvals", "Development approvals", { view: ["developments.view"], approve: ["developments.edit"], reject: ["developments.edit"] }),
      ]),
      page("contacts", "Contacts", [row("contacts", "Contacts", { view: ["inquiries.view"], create: ["leads.create"], edit: ["leads.edit"], delete: ["leads.delete"] })]),
      page("leads", "Leads", [row("leads", "Leads", leadActions())]),
    ];
  }
  return [
    page("dashboard", "Dashboard", [row("dashboard", "Dashboard", { view: ["listings.view"] })]),
    page("listings", "Listings", [
      row("listings", "Listings", {
        view: ["listings.view"], create: ["listings.create"], edit: ["listings.edit"], delete: ["listings.delete"],
        archive: ["listings.archive"], feature: ["listings.feature"], export: ["listings.export"],
      }),
      row("approvals", "Listing approvals", { view: ["listings.view", "moderation.view"], approve: ["listings.moderate"], reject: ["listings.moderate"] }),
    ]),
    page("contacts", "Contacts", [row("contacts", "Contacts", { view: ["inquiries.view"], create: ["leads.create"], edit: ["leads.edit"], delete: ["leads.delete"] })]),
    page("leads", "Leads", [row("leads", "Leads", leadActions())]),
  ];
}

function leadActions() {
  return { ...crud("leads"), assign: ["leads.assign"], export: ["leads.export"] };
}

const DASHBOARD = { id: "dashboard", label: "Dashboard", pages: [page("dashboard", "Dashboard", [row("dashboard", "Dashboard", { view: ["dashboard.view", "analytics.view"] })])] };

const MENUS = [
  {
    id: "manage",
    label: "Manage",
    pages: [
      page("categories", "Categories", [
        row("requests", "Category requests", { view: ["categoryAccess.view"], approve: ["categoryAccess.decide"], reject: ["categoryAccess.decide"] }),
        row("options", "Types and options", crud("taxonomy")),
      ]),
      page("locations", "Locations", [
        row("countries", "Country", crud("locations")),
        row("states", "State", crud("locations")),
        row("cities", "City", crud("locations")),
        row("communities", "Community", crud("locations")),
        row("sub-communities", "Sub Community", crud("locations")),
        // Nearby countries for the homepage hero (0092).
        row("country-groups", "Country groups", crud("locations")),
      ]),
      page("reviews", "Reviews", [
        row("reviews", "Reviews", {
          view: ["reviews.view", "moderation.view"], publish: ["reviews.moderate", "reviews.publish"], reject: ["reviews.moderate", "reviews.reject"],
          archive: ["reviews.archive"], delete: ["reviews.delete"],
        }),
      ]),
      page("live-chat", "Live Chat", [row("chats", "Chats", { view: ["supportChat.view"], reply: ["supportChat.reply"] })]),
      page("reports", "Reports", [
        row("reports", "Reports", { view: ["reports.view"], create: ["reports.create"], edit: ["reports.edit"], assign: ["reports.assign"], resolve: ["reports.resolve"] }),
      ]),
      page("api-imports", "API Imports", [row("imports", "API imports", { view: ["api.view"], manage: ["api.manage"] })]),
      page("feed-mappings", "Feed Mappings", [row("mappings", "Feed mappings", { view: ["listings.moderate"], edit: ["listings.moderate"] })]),
    ],
  },
  {
    id: "billing",
    label: "Billing",
    pages: [
      page("transactions", "Transactions", [
        row("transactions", "Transactions", { view: ["finance.view"], export: ["finance.export"], refund: ["finance.refund"], payout: ["finance.payout"] }),
      ]),
      page("plans", "Plans", [row("plans", "Plans", { view: ["finance.view"], edit: ["finance.plans"] })]),
      page("payment-settings", "Payment Settings", [
        row("payment-settings", "Payment settings", { view: ["settings.view", "finance.view"], edit: ["settings.manage", "finance.plans"] }),
      ]),
    ],
  },
  {
    id: "marketing",
    label: "Marketing",
    pages: [
      page("blog", "Blog & Articles", [
        row("articles", "Articles", { view: ["content.view"], create: ["content.create"], edit: ["content.edit"], publish: ["content.publish"], archive: ["content.delete"] }),
      ]),
      page("pages", "Pages", [row("pages", "Pages", { view: ["content.view"], create: ["content.create"], edit: ["content.edit"], publish: ["content.publish"] })]),
      page("media", "Media Library", [
        row("media", "Media", { view: ["media.view"], upload: ["media.create"], edit: ["media.edit"], delete: ["media.delete"] }),
      ]),
    ],
  },
  {
    id: "access-management",
    label: "Access Management",
    pages: [
      page("roles", "Roles", [row("roles", "Roles", crud("roles"))]),
      page("users", "Users", [
        row("users", "Users", {
          view: ["users.view"], create: ["users.create"], edit: ["users.edit", "accessManagement.manageUsers"], delete: ["users.delete", "accessManagement.manageUsers"],
          suspend: ["users.suspend"], impersonate: ["users.impersonate"],
        }),
      ]),
    ],
  },
  {
    id: "settings",
    label: "Settings",
    pages: [
      page("general", "General Settings", [row("general", "General settings", { view: ["settings.view"], edit: ["settings.edit"], secure: ["settings.manage"] })]),
      // Every email write on the API is emails.manage, so Edit counts as Send (owner, 2026-12-05).
      page("emails", "Emails", [row("emails", "Emails", { view: ["emails.view"], edit: ["emails.edit", "emails.manage"], send: ["emails.manage"] })]),
      page("seo-analytics", "SEO & Analytics", [row("seo-analytics", "SEO & analytics", { view: ["analytics.view"], export: ["analytics.export"] })]),
      page("seo-pages", "SEO Pages", [row("seo-pages", "SEO pages", { view: ["seo.view"], edit: ["seo.edit"] })]),
      page("system-logs", "System Logs", [
        row("logs", "System logs", { view: ["system.view", "systemLogs.view"], export: ["system.export", "systemLogs.export"], resolve: ["systemLogs.resolve"] }),
      ]),
    ],
  },
  {
    id: "planning",
    label: "Planning",
    pages: [page("upcoming", "Upcoming Developments", [row("board", "Development board", { view: ["devBoard.view"], edit: ["devBoard.edit"] })])],
  },
  {
    id: "control-center",
    label: "Control Center",
    pages: [
      page("companies", "Companies", [
        row("companies", "Companies", {
          ...crud("companies"), archive: ["companies.archive"], verify: ["companies.verify"], suspend: ["companies.suspend"],
        }),
        row("agents", "Agents", crud("agents")),
      ]),
      page("individuals", "Individuals", [
        row("individuals", "Individuals", {
          ...crud("individuals"), archive: ["individuals.archive"], verify: ["individuals.verify"], suspend: ["individuals.suspend"],
        }),
      ]),
    ],
  },
];

function buildTabs() {
  const categories = [...CATEGORY_DEFINITIONS]
    .sort((a, b) => CATEGORY_ORDER.indexOf(a.listingType) - CATEGORY_ORDER.indexOf(b.listingType))
    .map((definition) => ({ id: definition.listingType, label: definition.label, category: definition.listingType, pages: categoryPages(definition.listingType) }));
  return [DASHBOARD, ...categories, ...MENUS].map((tab) => ({
    id: tab.id,
    label: tab.label,
    category: tab.category ?? null,
    pages: tab.pages.map((pageNode) => ({
      id: pageNode.id,
      label: pageNode.label,
      rows: pageNode.rows.map((rowNode) => ({
        id: rowNode.id,
        label: rowNode.label,
        actions: Object.entries(rowNode.actions).map(([action, unlocks]) => ({
          action,
          label: LABELS[action] ?? action,
          key: `${tab.id}:${pageNode.id}:${rowNode.id}:${action}`,
          unlocks,
        })),
      })),
    })),
  }));
}

const TABS = buildTabs();

/** key → { category, unlocks } for every action. */
const ACTIONS = new Map(
  TABS.flatMap((tab) => tab.pages.flatMap((pageNode) => pageNode.rows.flatMap((rowNode) =>
    rowNode.actions.map((entry) => [entry.key, { category: tab.category, unlocks: entry.unlocks, action: entry.action }])
  )))
);

/** The layout the role editor draws (served by /v1/admin/permission-catalog). */
export function menuPermissionCatalog() {
  return TABS;
}

export function isMenuPermissionKey(key) {
  return ACTIONS.has(String(key));
}

export function allMenuPermissionKeys() {
  return [...ACTIONS.keys()];
}

/** `ALL` stands for every category in a code's category set. */
export const ALL_CATEGORIES = "*";

/**
 * What a role's menu keys allow at the route level: the codes they unlock, and for each code the
 * categories it holds in (`ALL_CATEGORIES` when any key unlocking it is not on a category tab).
 */
export function unlockedByMenuKeys(keys) {
  const codes = new Set();
  const categoriesByCode = new Map();
  for (const key of keys) {
    const entry = ACTIONS.get(String(key));
    if (!entry) continue;
    for (const code of entry.unlocks) {
      codes.add(code);
      const current = categoriesByCode.get(code);
      if (current === ALL_CATEGORIES) continue;
      if (!entry.category) categoriesByCode.set(code, ALL_CATEGORIES);
      else categoriesByCode.set(code, new Set([...(current || []), entry.category]));
    }
  }
  return { codes, categoriesByCode };
}

/**
 * A role saved before menu permissions, read as menu keys: an action is held when the role holds
 * the first code it unlocks, and — on a category tab — the role's category scope covers that
 * category (`categories` null means every category). So an old role behaves as it always did.
 */
export function menuKeysFromCodes(codes, categories = null) {
  const held = codes instanceof Set ? codes : new Set(codes);
  const keys = [];
  for (const [key, entry] of ACTIONS) {
    if (entry.category && categories && !categories.has(entry.category)) continue;
    if (held.has(entry.unlocks[0])) keys.push(key);
  }
  return keys;
}
