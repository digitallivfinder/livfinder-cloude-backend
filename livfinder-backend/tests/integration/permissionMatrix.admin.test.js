import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { client, ensureTestPassword, adminEmail, queryOne, query, execute } from "../helpers/testApp.js";
import { closePool } from "../../src/db/pool.js";
import { hashPassword } from "../../src/modules/auth/passwords.js";
import { ulid } from "../../src/utils/ids.js";
import { allMenuPermissionKeys, menuPermissionCatalog } from "../../src/modules/admin/menuPermissions.js";

/**
 * Every admin permission, one at a time (owner request 2026-12-06).
 *
 * For each key two staff users call the API it protects:
 *   with     a role holding only that key (and the View it needs);
 *   without  a role holding every other key.
 * "with" must get through (anything but 401/403/404); "without" must be refused (403, or 404
 * where a record is hidden). Keys with no API behind them are reported as such, not as passes.
 *
 * It really approves, archives and deletes records, so it runs only on the scratch database and
 * only when asked: RUN_PERMISSION_MATRIX=1 DB_NAME=livfinder_ci npx vitest run <this file>.
 * Results go to PERMISSION_REPORT (JSON) for the report.
 */
const ENABLED = process.env.RUN_PERMISSION_MATRIX === "1";
const PASSWORD = "LivFinder!2026";
const KEYS = allMenuPermissionKeys();
const CATEGORIES = ["real-estate", "real-estate-developments", "cars", "yachts", "jets", "helicopters", "watches"];
const results = [];

const users = {};
const roles = {};
const f = {};
const superAdmin = client();

async function makeStaff(name) {
  const role = await execute(
    "INSERT INTO roles (code, name, description, is_system, created_at, menu_permissions_at) VALUES (?, ?, 'Permission matrix test', 0, NOW(3), NOW(3))",
    [`matrix_${name}_${Date.now()}`, `Matrix ${name}`]
  );
  const email = `matrix-${name}-${Date.now()}@example.test`;
  const user = await execute(
    `INSERT INTO users (public_id, email, email_normalized, password_hash, password_updated_at, status, first_name, last_name, display_name, email_verified_at, created_at)
     VALUES (?, ?, ?, ?, NOW(3), 'active', 'Matrix', ?, ?, NOW(3), NOW(3))`,
    [ulid(), email, email, await hashPassword(PASSWORD), name, `Matrix ${name}`]
  );
  await execute("INSERT INTO user_roles (user_id, role_id, granted_at) VALUES (?, ?, NOW(3))", [user.insertId, role.insertId]);
  const c = client();
  await c.login(email, PASSWORD);
  users[name] = { id: user.insertId, client: c };
  roles[name] = role.insertId;
}

async function setKeys(name, keys) {
  await execute("DELETE FROM role_menu_permissions WHERE role_id = ?", [roles[name]]);
  for (const key of keys) await execute("INSERT INTO role_menu_permissions (role_id, permission_key) VALUES (?, ?)", [roles[name], key]);
}

/**
 * Permissions that open the same thing by design. The user "without" a key also lacks the rest
 * of its group, and the report says so:
 *   Listings → View and Listing approvals → View both open a listing (likewise Developments);
 *   Contacts → Create in any category creates a contact (a contact has no category of its own);
 *   Emails → Edit counts as Send (owner, 2026-12-05).
 */
function sharedGroup(key) {
  const [tab, page, row, action] = key.split(":");
  if (CATEGORIES.includes(tab) && page === "listings" && action === "view") {
    return KEYS.filter((other) => other.startsWith(`${tab}:listings:`) && other.endsWith(":view"));
  }
  if (CATEGORIES.includes(tab) && page === "contacts" && action === "create") {
    return KEYS.filter((other) => other.endsWith(":contacts:contacts:create"));
  }
  if (tab === "settings" && page === "emails" && ["edit", "send"].includes(action)) {
    return ["settings:emails:emails:edit", "settings:emails:emails:send"];
  }
  return [key];
}

/** The View an action needs: its row's, as the role editor adds it. */
function withView(key) {
  const [tab, page, row] = key.split(":");
  const view = `${tab}:${page}:${row}:view`;
  return KEYS.includes(view) ? [...new Set([key, view])] : [key];
}

const first = (response) => (response.body?.items ?? response.body?.data ?? [])[0]?.id ?? null;
const nth = (response, index) => (response.body?.items ?? response.body?.data ?? [])[index]?.id ?? null;

/* ------------------------------------------------------------------------ */
/* The API call behind each key                                              */
/* ------------------------------------------------------------------------ */

const GET = (path, query) => ({ method: "get", path, query });
const SEND = (method, path, body) => ({ method, path, body });

/** The probes for one key, or a reason there is nothing on the API to test. */
function probesFor(key) {
  const [tab, page, row, action] = key.split(":");
  if (CATEGORIES.includes(tab)) return categoryProbes(tab, page, row, action);
  const table = {
    "dashboard:dashboard:dashboard:view": [GET("/v1/admin/dashboard")],
    "manage:categories:requests:view": "No admin API reads category requests on their own; they show on the company page (companies.view).",
    "manage:categories:requests:approve": [SEND("patch", `/v1/admin/companies/${f.company}/category-access`, { categoryId: "car", decision: "approve" })],
    "manage:categories:requests:reject": [SEND("patch", `/v1/admin/companies/${f.company}/category-access`, { categoryId: "car", decision: "reject", reason: "Matrix test" })],
    "manage:categories:options:view": [GET("/v1/admin/categories")],
    "manage:categories:options:create": [SEND("post", "/v1/admin/brands", { name: `Matrix brand ${Date.now()}`, categoryId: "car" })],
    "manage:categories:options:edit": [SEND("patch", `/v1/admin/categories/${f.category}`, { name: f.categoryName })],
    "manage:categories:options:delete": [SEND("delete", `/v1/admin/brands/${f.brand}`)],
    "manage:reviews:reviews:view": [GET("/v1/admin/reviews")],
    "manage:reviews:reviews:publish": [SEND("patch", `/v1/admin/reviews/${f.review}/moderation`, { decision: "unhide" })],
    "manage:reviews:reviews:reject": [SEND("patch", `/v1/admin/reviews/${f.review}/moderation`, { decision: "hide", note: "Matrix" })],
    "manage:reviews:reviews:archive": [SEND("patch", `/v1/admin/reviews/${f.review}/moderation`, { decision: "archive" })],
    "manage:reviews:reviews:delete": [SEND("delete", `/v1/admin/reviews/${f.reviewToDelete}`)],
    "manage:live-chat:chats:view": [GET("/v1/chat/conversations", { scope: "support" })],
    "manage:live-chat:chats:reply": f.supportConversation
      ? [SEND("post", `/v1/chat/conversations/${f.supportConversation}/messages`, { message: "Matrix test reply" })]
      : "No support conversation in the test data to reply to.",
    "manage:reports:reports:view": [GET("/v1/admin/reports")],
    "manage:reports:reports:create": "No API creates a report from admin (reports.create guards nothing).",
    "manage:reports:reports:edit": [SEND("patch", `/v1/admin/reports/${f.report}`, { action: "note", note: "Matrix note" })],
    "manage:reports:reports:assign": [SEND("patch", `/v1/admin/reports/${f.report}`, { action: "assign" })],
    "manage:reports:reports:resolve": [SEND("patch", `/v1/admin/reports/${f.report}`, { action: "triage", note: "Matrix" })],
    "manage:api-imports:imports:view": [GET("/v1/admin/listing-imports")],
    "manage:api-imports:imports:manage": f.apiClient ? [SEND("patch", `/v1/admin/api-clients/${f.apiClient}`, { status: "active" })] : "No API client in the test data.",
    "manage:feed-mappings:mappings:view": [GET("/v1/admin/feed-mappings")],
    "manage:feed-mappings:mappings:edit": f.feedMapping ? [SEND("put", `/v1/admin/feed-mappings/${f.feedMapping}`, { targetId: null })] : "No feed mapping in the test data.",
    "billing:transactions:transactions:view": "The admin Transactions page is a placeholder: no API.",
    "billing:transactions:transactions:export": "No API (Transactions is a placeholder).",
    "billing:transactions:transactions:refund": "No API (Transactions is a placeholder).",
    "billing:transactions:transactions:payout": "No API (Transactions is a placeholder).",
    "billing:plans:plans:view": [GET("/v1/admin/plans")],
    "billing:plans:plans:edit": [SEND("patch", `/v1/admin/plans/${f.plan}`, { name: f.planName })],
    "billing:payment-settings:payment-settings:view": [GET("/v1/admin/settings/payment")],
    "billing:payment-settings:payment-settings:edit": [SEND("patch", "/v1/admin/settings/payment/access", {})],
    "marketing:blog:articles:view": [GET("/v1/admin/articles")],
    "marketing:blog:articles:create": [SEND("post", "/v1/admin/articles", { title: "" })],
    "marketing:blog:articles:edit": [SEND("patch", `/v1/admin/articles/${f.article}`, { title: "" })],
    "marketing:blog:articles:publish": [SEND("patch", `/v1/admin/articles/${f.article}/status`, { status: "published" })],
    "marketing:blog:articles:archive": [SEND("patch", `/v1/admin/articles/${f.article}/status`, { status: "archived" })],
    "marketing:pages:pages:view": "The admin Pages screen is a placeholder: no API of its own.",
    "marketing:pages:pages:create": "No API (Pages is a placeholder).",
    "marketing:pages:pages:edit": "No API (Pages is a placeholder).",
    "marketing:pages:pages:publish": "No API (Pages is a placeholder).",
    "marketing:media:media:view": [GET("/v1/admin/media")],
    "marketing:media:media:upload": "Uploads go through the shared upload API, which no admin permission guards.",
    "marketing:media:media:edit": f.media ? [SEND("patch", `/v1/admin/media/${f.media}`, { title: "Matrix" })] : "No media in the test data.",
    "marketing:media:media:delete": f.mediaToDelete ? [SEND("delete", `/v1/admin/media/${f.mediaToDelete}`)] : "No media in the test data.",
    "access-management:roles:roles:view": [GET("/v1/admin/roles")],
    "access-management:roles:roles:create": [SEND("post", "/v1/admin/roles", { name: "", menuPermissions: [] })],
    "access-management:roles:roles:edit": [SEND("patch", `/v1/admin/roles/${f.role}`, { name: "" })],
    "access-management:roles:roles:delete": [SEND("delete", `/v1/admin/roles/${f.roleToDelete}`)],
    "access-management:users:users:view": [GET("/v1/admin/access-users")],
    "access-management:users:users:create": [SEND("post", "/v1/admin/access-users", { firstName: "" })],
    "access-management:users:users:edit": [SEND("patch", `/v1/admin/access-users/${f.staffUser}`, { firstName: "" })],
    "access-management:users:users:delete": [SEND("delete", `/v1/admin/access-users/${f.staffUserToDelete}`)],
    "access-management:users:users:suspend": [SEND("patch", `/v1/admin/users/${f.staffUser}/status`, { status: "" })],
    "access-management:users:users:impersonate": "No API impersonates a user (users.impersonate guards nothing).",
    "settings:general:general:view": [GET("/v1/admin/settings/general")],
    "settings:general:general:edit": [SEND("patch", "/v1/admin/settings/general", {})],
    "settings:general:general:secure": [SEND("patch", "/v1/admin/settings/security", {})],
    "settings:emails:emails:view": [GET("/v1/admin/emails")],
    "settings:emails:emails:edit": [SEND("post", "/v1/admin/emails/suppressions", { email: "" })],
    "settings:emails:emails:send": [SEND("post", "/v1/admin/emails/suppressions", { email: "" })],
    "settings:seo-analytics:seo-analytics:view": [GET("/v1/admin/seo-analytics")],
    "settings:seo-analytics:seo-analytics:export": "The SEO & Analytics export is built in the browser: no API.",
    "settings:seo-pages:seo-pages:view": [GET("/v1/admin/seo/pages")],
    "settings:seo-pages:seo-pages:edit": [SEND("post", "/v1/admin/seo/pages", {})],
    "settings:system-logs:logs:view": [GET("/v1/admin/system-logs")],
    "settings:system-logs:logs:export": "The system log export is built in the browser: no API.",
    "settings:system-logs:logs:resolve": "System logs are read only: no API resolves one.",
    "planning:upcoming:board:view": [GET("/v1/admin/dev-board/board")],
    "planning:upcoming:board:edit": [SEND("post", "/v1/admin/dev-board/labels", { name: "" })],
    "control-center:companies:companies:view": [GET("/v1/admin/companies")],
    "control-center:companies:companies:create": [SEND("post", "/v1/admin/companies", {})],
    "control-center:companies:companies:edit": [SEND("patch", `/v1/admin/companies/${f.company}`, { businessName: "" })],
    "control-center:companies:companies:delete": "No API deletes a company (companies.delete guards nothing).",
    "control-center:companies:companies:archive": "No API archives a company (companies.archive guards nothing).",
    "control-center:companies:companies:verify": [SEND("patch", `/v1/admin/companies/${f.company}/verification`, { decision: "" })],
    "control-center:companies:companies:suspend": [SEND("patch", `/v1/admin/companies/${f.company}/status`, { status: "" })],
    "control-center:companies:agents:view": [GET("/v1/admin/agents")],
    "control-center:companies:agents:create": [SEND("post", "/v1/admin/agents", {})],
    "control-center:companies:agents:edit": [SEND("patch", `/v1/admin/agents/${f.agent}`, { firstName: "" })],
    "control-center:companies:agents:delete": "No API deletes an agent (agents.delete guards nothing).",
    "control-center:individuals:individuals:view": [GET("/v1/admin/individuals")],
    "control-center:individuals:individuals:create": [SEND("post", "/v1/admin/individuals", {})],
    "control-center:individuals:individuals:edit": [SEND("patch", `/v1/admin/individuals/${f.individual}`, { firstName: "" })],
    "control-center:individuals:individuals:delete": "No API deletes an individual (individuals.delete guards nothing).",
    "control-center:individuals:individuals:archive": "No API archives an individual (individuals.archive guards nothing).",
    "control-center:individuals:individuals:verify": [SEND("patch", `/v1/admin/individuals/${f.individual}/verification`, { decision: "" })],
    "control-center:individuals:individuals:suspend": "No API suspends an individual (individuals.suspend guards nothing).",
  };
  if (page === "locations" && row === "country-groups") {
    // Invalid bodies and an unknown id: "with" gets past the guard (422 / 404), "without" gets 403.
    return {
      view: [GET("/v1/admin/country-groups")],
      create: [SEND("post", "/v1/admin/country-groups", {})],
      edit: [SEND("patch", "/v1/admin/country-groups/999999999", {})],
      delete: [SEND("delete", `/v1/admin/country-groups/${f.countryGroup}`)],
    }[action];
  }
  if (page === "locations") {
    const level = { countries: "country", states: "state", cities: "city", communities: "community", "sub-communities": "sub_community" }[row];
    const target = f.locations[row];
    return {
      view: [GET(`/v1/admin/locations/${target.id}`)],
      create: [SEND("post", "/v1/admin/locations", { level, name: `Matrix ${level} ${Date.now()}`, parentId: target.parentId, status: "draft" })],
      edit: [SEND("patch", `/v1/admin/locations/${target.id}`, { name: target.name })],
      delete: target.spare ? [SEND("delete", `/v1/admin/locations/${target.spare}`)] : "No unused location at this level in the test data.",
    }[action];
  }
  return table[key] ?? "Not mapped in this test.";
}

function categoryProbes(cat, page, row, action) {
  const L = f.listings[cat] ?? {};
  const developments = cat === "real-estate-developments";
  if (page === "dashboard") return [GET(`/v1/admin/categories/${cat}/dashboard`)];
  if (page === "listings" && developments) {
    const D = f.developments;
    if (row === "developments") {
      return {
        view: [GET(`/v1/admin/developments/${D.a}`)],
        create: [SEND("post", "/v1/admin/developments", {})],
        edit: [SEND("patch", `/v1/admin/developments/${D.a}`, {})],
        delete: [SEND("delete", `/v1/admin/developments/${D.c}`)],
      }[action];
    }
    return {
      view: [GET("/v1/admin/developments", { moderation: "pending" })],
      approve: [SEND("patch", `/v1/admin/developments/${D.b}/changes`, { decision: "approve" })],
      reject: [SEND("patch", `/v1/admin/developments/${D.b}/changes`, { decision: "reject", reason: "Matrix" })],
    }[action];
  }
  if (page === "listings") {
    if (!L.a) return "No listing in this category in the test data.";
    if (row === "listings") {
      return {
        view: [GET(`/v1/admin/listings/${L.a}`)],
        create: "No admin API creates a listing (listings.create guards nothing in admin).",
        edit: [SEND("patch", `/v1/admin/listings/${L.a}`, { title: L.title })],
        delete: [SEND("delete", `/v1/admin/listings/${L.c}`)],
        archive: [SEND("patch", `/v1/admin/listings/${L.b}/moderation`, { decision: "archive", reason: "Matrix" })],
        feature: [SEND("patch", `/v1/admin/listings/${L.b}/moderation`, { decision: "feature" })],
        export: "The listings export is built in the browser: no API.",
      }[action];
    }
    return {
      view: [GET(`/v1/admin/listings/${L.a}`)],
      approve: [SEND("patch", `/v1/admin/listings/${L.b}/moderation`, { decision: "approve" })],
      reject: [SEND("patch", `/v1/admin/listings/${L.b}/moderation`, { decision: "reject", reason: "Matrix test" })],
    }[action];
  }
  if (page === "contacts") {
    const C = f.contacts[cat];
    return {
      view: [GET("/v1/admin/contacts", { category: cat })],
      create: [SEND("post", "/v1/admin/contacts", { category: cat })],
      edit: C ? [SEND("patch", `/v1/admin/contacts/${C}`, { category: cat })] : "No contact in this category in the test data.",
      delete: C ? [SEND("delete", `/v1/admin/contacts/${C}`, { category: cat })] : "No contact in this category in the test data.",
    }[action];
  }
  if (page === "leads") {
    const lead = f.leads[cat];
    return {
      view: [GET("/v1/admin/leads", { category: cat })],
      create: "No admin API creates a lead (leads.create is used by Contacts → Create).",
      edit: lead ? [SEND("patch", `/v1/admin/leads/${lead}`, { priority: "normal" })] : "No lead in this category in the test data.",
      delete: "No admin API deletes a lead (leads.delete is used by Contacts → Delete).",
      assign: lead ? [SEND("patch", `/v1/admin/leads/${lead}`, { ownerAgentId: null })] : "No lead in this category in the test data.",
      export: "The leads export is built in the browser: no API.",
    }[action];
  }
  return "Not mapped in this test.";
}

/* ------------------------------------------------------------------------ */

const PERMISSION_CODES = new Set(["FORBIDDEN", "STEP_UP_REQUIRED"]);

async function call(c, probe) {
  if (probe.method === "get") return c.get(probe.path, probe.query);
  return c.send(probe.method, probe.path, probe.body ?? {});
}

/** Through: not refused for permission (401/403) and not hidden (404). */
const through = (response) => ![401, 403, 404].includes(response.status) || response.body?.error?.code === "STEP_UP_REQUIRED";
const refused = (response) => response.status === 403 || response.status === 404;

describe.skipIf(!ENABLED)("admin permissions, one key at a time", () => {
  beforeAll(async () => {
    await ensureTestPassword(PASSWORD);
    await superAdmin.login(await adminEmail("super_admin"), PASSWORD);
    await superAdmin.stepUp();
    await makeStaff("with");
    await makeStaff("without");

    const list = (path, query) => superAdmin.get(path, { pageSize: 5, ...query });
    f.listings = {};
    f.contacts = {};
    f.leads = {};
    for (const cat of CATEGORIES) {
      if (cat !== "real-estate-developments") {
        const r = await list("/v1/admin/listings", { category: cat });
        const items = r.body?.items ?? [];
        f.listings[cat] = { a: items[0]?.id, b: items[1]?.id, c: items[2]?.id, title: items[0]?.title };
      }
      f.contacts[cat] = first(await list("/v1/admin/contacts", { category: cat }));
      f.leads[cat] = first(await list("/v1/admin/leads", { category: cat }));
    }
    const devs = await list("/v1/admin/developments");
    f.developments = { a: nth(devs, 0), b: nth(devs, 1), c: nth(devs, 2) };
    f.company = first(await list("/v1/admin/companies"));
    f.individual = first(await list("/v1/admin/individuals"));
    f.agent = first(await list("/v1/admin/agents"));
    const reviews = await list("/v1/admin/reviews");
    f.review = nth(reviews, 0);
    f.reviewToDelete = nth(reviews, 1);
    f.report = first(await list("/v1/admin/reports"));
    f.article = first(await list("/v1/admin/articles"));
    const media = await list("/v1/admin/media");
    f.media = nth(media, 0);
    f.mediaToDelete = nth(media, 1);
    const plans = await list("/v1/admin/plans");
    f.plan = first(plans);
    f.planName = (plans.body?.items ?? plans.body?.data ?? [])[0]?.name;
    const categories = await list("/v1/admin/categories");
    f.category = first(categories);
    f.categoryName = (categories.body?.items ?? [])[0]?.name;
    f.brand = (await queryOne(
      "SELECT b.public_id FROM brands b WHERE b.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM listings l WHERE l.brand_id = b.id AND l.deleted_at IS NULL) ORDER BY b.id DESC LIMIT 1"
    ))?.public_id;
    f.apiClient = first(await list("/v1/admin/api-clients"));
    // Records the seed data lacks, made here so their permissions can be tested too.
    const { recordUnmapped } = await import("../../src/modules/feeds/valueMappings.js");
    await recordUnmapped({ type: "amenity", value: `Matrix amenity ${Date.now()}` });
    f.feedMapping = (await queryOne("SELECT id FROM feed_value_mappings WHERE is_active = 1 ORDER BY is_unmapped DESC, id DESC LIMIT 1"))?.id ?? null;
    f.supportConversation = ulid();
    await execute("INSERT INTO conversations (public_id, kind, subject, status) VALUES (?, 'support', 'Matrix support chat', 'open')", [f.supportConversation]);
    // A lead (and its contact) in Real Estate Developments.
    const devLead = await queryOne(
      `SELECT l.id, l.public_id, c.public_id AS contact FROM leads l JOIN crm_contacts c ON c.id = l.contact_id
        WHERE l.root_category_id = 1 AND l.deleted_at IS NULL AND l.public_id <> ? ORDER BY l.id DESC LIMIT 1`,
      [f.leads["real-estate"] ?? ""]
    );
    if (devLead) {
      await execute("UPDATE leads SET root_category_id = 7 WHERE id = ?", [devLead.id]);
      f.leads["real-estate-developments"] = devLead.public_id;
      f.contacts["real-estate-developments"] = devLead.contact;
    }
    // A role and a staff user of our own to edit and delete.
    const spare = await execute("INSERT INTO roles (code, name, is_system, created_at) VALUES (?, 'Matrix spare', 0, NOW(3))", [`matrix_spare_${Date.now()}`]);
    f.role = spare.insertId;
    f.roleToDelete = (await execute("INSERT INTO roles (code, name, is_system, created_at) VALUES (?, 'Matrix spare empty', 0, NOW(3))", [`matrix_empty_${Date.now()}`])).insertId;
    for (const name of ["spare-a", "spare-b"]) {
      const email = `matrix-${name}-${Date.now()}@example.test`;
      const publicId = ulid();
      const user = await execute(
        `INSERT INTO users (public_id, email, email_normalized, password_hash, status, first_name, last_name, display_name, email_verified_at, created_at)
         VALUES (?, ?, ?, 'x', 'active', 'Matrix', ?, ?, NOW(3), NOW(3))`,
        [publicId, email, email, name, `Matrix ${name}`]
      );
      await execute("INSERT INTO user_roles (user_id, role_id, granted_at) VALUES (?, ?, NOW(3))", [user.insertId, spare.insertId]);
      if (name === "spare-a") f.staffUser = publicId; else f.staffUserToDelete = publicId;
    }
    // A country group with no members, for the delete probe ("without" runs first and is refused).
    f.countryGroup = (await execute("INSERT INTO country_groups (name) VALUES (?)", [`Matrix group ${Date.now()}`])).insertId;
    f.locations = {};
    for (const [row, level] of [["countries", "country"], ["states", "state"], ["cities", "city"], ["communities", "community"], ["sub-communities", "sub_community"]]) {
      const target = await queryOne(
        "SELECT l.public_id, l.name, p.public_id AS parent FROM locations l LEFT JOIN locations p ON p.id = l.parent_id WHERE l.level = ? AND l.deleted_at IS NULL ORDER BY l.id LIMIT 1",
        [level]
      );
      // One nothing uses — no listings, no children — to delete.
      const spare = await queryOne(
        `SELECT l.public_id FROM locations l
          WHERE l.level = ? AND l.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM locations c WHERE c.parent_id = l.id)
            AND NOT EXISTS (SELECT 1 FROM listings x WHERE x.location_id = l.id OR x.country_id = l.id OR x.state_id = l.id OR x.city_id = l.id OR x.community_id = l.id OR x.sub_community_id = l.id)
          ORDER BY l.id DESC LIMIT 1`,
        [level]
      );
      f.locations[row] = { id: target?.public_id, name: target?.name, parentId: target?.parent ?? null, spare: spare?.public_id ?? null };
    }
  });

  afterAll(async () => {
    await execute("DELETE FROM country_groups WHERE name LIKE 'Matrix group %'");
    if (process.env.PERMISSION_REPORT) writeFileSync(process.env.PERMISSION_REPORT, JSON.stringify({ surface: "admin", results }, null, 2));
    for (const name of ["with", "without"]) {
      if (!users[name]) continue;
      await execute("DELETE FROM user_sessions WHERE user_id = ?", [users[name].id]);
      await execute("DELETE FROM user_roles WHERE user_id = ?", [users[name].id]);
      await execute("DELETE FROM users WHERE id = ?", [users[name].id]);
      await execute("DELETE FROM role_menu_permissions WHERE role_id = ?", [roles[name]]);
      await execute("DELETE FROM roles WHERE id = ?", [roles[name]]);
    }
    await closePool();
  });

  for (const key of KEYS) {
    it(key, async () => {
      const probes = probesFor(key);
      if (!Array.isArray(probes)) {
        results.push({ key, status: "no-api", note: probes });
        return;
      }
      await setKeys("with", withView(key));
      const group = sharedGroup(key);
      await setKeys("without", KEYS.filter((other) => !group.includes(other)));
      await users.with.client.stepUp();
      await users.without.client.stepUp();
      const rows = [];
      for (const probe of probes) {
        const yes = await call(users.with.client, probe);
        const no = await call(users.without.client, probe);
        rows.push({
          call: `${probe.method.toUpperCase()} ${probe.path}${probe.query ? `?${new URLSearchParams(probe.query)}` : ""}`,
          with: yes.status, withCode: yes.body?.error?.code ?? null,
          without: no.status, withoutCode: no.body?.error?.code ?? null,
          withOk: through(yes), withoutOk: refused(no),
        });
      }
      const pass = rows.every((entry) => entry.withOk && entry.withoutOk);
      results.push({ key, status: pass ? "pass" : "fail", probes: rows, sharedWith: group.length > 1 ? group.filter((other) => other !== key) : [] });
      expect(pass, JSON.stringify(rows)).toBe(true);
    });
  }
});
