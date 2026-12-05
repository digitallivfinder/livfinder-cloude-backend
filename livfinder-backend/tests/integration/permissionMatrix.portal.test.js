import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { client, ensureTestPassword, findPortalOwner, queryOne, query, execute } from "../helpers/testApp.js";
import { closePool } from "../../src/db/pool.js";
import { hashPassword } from "../../src/modules/auth/passwords.js";
import { ulid } from "../../src/utils/ids.js";
import { CATEGORY_DEFINITIONS } from "../../src/utils/categories.js";
import { allPortalKeys } from "../../src/modules/portal/portalPermissions.js";

/**
 * Every client portal permission, one at a time (owner request 2026-12-06), on a company that has
 * all seven categories.
 *
 * Two members of the company call the API each key protects:
 *   with     a custom role holding every key;
 *   without  the same role minus this one key.
 * So the only difference between them is the key under test. "with" must get through (anything
 * but 401/403/404); "without" must be refused (403, or 404 where a record is hidden). For an
 * All records key, "without" sees only their own records (none), so the company's record is
 * hidden from them. Keys that only show or hide a page or button are tested in the portal's own
 * code (frontend portalPermissionMatrix.test.js); here they are reported as "ui".
 *
 * Runs only on the scratch database and only when asked:
 *   RUN_PERMISSION_MATRIX=1 DB_NAME=livfinder_ci npx vitest run <this file>
 */
const ENABLED = process.env.RUN_PERMISSION_MATRIX === "1";
const PASSWORD = "LivFinder!2026";
const TYPES = ["real-estate", "real-estate-developments", "cars", "yachts", "jets", "helicopters", "watches"];
const KEYS = allPortalKeys(TYPES);
const results = [];

const owner = client();
const members = {};
const f = {};

const GET = (path, query) => ({ method: "get", path, query });
const SEND = (method, path, body) => ({ method, path, body });
const UI = (note) => ({ ui: note });
const NONE = (note) => ({ none: note });
/** Compare how many records each sees: with All records more than without (who sees only their own). */
const COUNT = (path, query) => ({ count: GET(path, query) });

function probesFor(key) {
  const [tab, page, row, action] = key.split(":");
  if (TYPES.includes(tab)) return categoryProbes(tab, page, row, action);
  const table = {
    "main:dashboard:dashboard:view": UI("The Dashboard always opens (it is a member's landing page); its figures follow All records."),
    "main:dashboard:dashboard:all": COUNT("/v1/portal/dashboard"),
    "main:messages:messages:view": f.enquiry ? [GET(`/v1/chat/conversations/${f.enquiry}`)] : NONE("No company enquiry chat in the test data."),
    "main:messages:messages:reply": f.enquiry ? [SEND("post", `/v1/chat/conversations/${f.enquiry}/messages`, { message: "Matrix reply" })] : NONE("No company enquiry chat in the test data."),
    "main:messages:messages:all": NONE("Chats are not limited to a member's own: anyone with Messages → View reads the company's enquiries."),
    "main:all-listings:all-listings:view": UI("Opens the All Listings page; the records on it follow each category's Listings → View."),
    "main:all-listings:all-listings:export": UI("The All Listings export is built in the browser."),
    "engagement:inquiries:inquiries:view": [GET("/v1/portal/inquiries")],
    "engagement:inquiries:inquiries:edit": f.inquiry ? [SEND("patch", `/v1/portal/inquiries/${f.inquiry}`, { status: "contacted" })] : NONE("No inquiry in the test data."),
    "engagement:inquiries:inquiries:all": f.inquiry ? [SEND("patch", `/v1/portal/inquiries/${f.inquiry}`, { status: "contacted" })] : NONE("No inquiry in the test data."),
    "engagement:inquiries:convert:create": f.inquiry ? [SEND("post", `/v1/portal/inquiries/${f.inquiry}/lead`, {})] : NONE("No inquiry in the test data."),
    "engagement:bookings:bookings:view": [GET("/v1/portal/bookings", { status: "all" })],
    "engagement:bookings:bookings:create": UI("Add viewing goes through the lead's Viewings (Leads → Viewings), which is tested per category."),
    "engagement:bookings:bookings:edit": f.booking ? [SEND("patch", `/v1/portal/bookings/${f.booking}`, { status: "confirmed" })] : NONE("No viewing in the test data."),
    "engagement:bookings:bookings:delete": f.booking ? [SEND("patch", `/v1/portal/bookings/${f.booking}`, { status: "cancelled" })] : NONE("No viewing in the test data."),
    "engagement:bookings:bookings:all": f.booking ? [SEND("patch", `/v1/portal/bookings/${f.booking}`, { status: "confirmed" })] : NONE("No viewing in the test data."),
    "engagement:offers:offers:view": [GET("/v1/portal/offers")],
    "engagement:offers:offers:respond": f.offer ? [SEND("patch", `/v1/portal/offers/${f.offer}`, { status: "declined" })] : NONE("No offer in the test data."),
    "engagement:offers:offers:all": f.offer ? [SEND("patch", `/v1/portal/offers/${f.offer}`, { status: "declined" })] : NONE("No offer in the test data."),
    "engagement:reviews:reviews:view": [GET("/v1/portal/reviews")],
    "engagement:reviews:reviews:approve": [SEND("post", `/v1/portal/reviews/${f.review ?? "none"}/decision`, { decision: "approve" })],
    "engagement:reviews:reviews:reject": [SEND("post", `/v1/portal/reviews/${f.review ?? "none"}/decision`, { decision: "reject" })],
    "engagement:reviews:reviews:reply": [SEND("post", `/v1/portal/reviews/${f.review ?? "none"}/response`, { body: "Matrix response" })],
    "finance:payments:payments:view": [GET("/v1/portal/payments")],
    "finance:payments:payments:export": UI("The payments statement is built in the browser."),
    "finance:payouts:payouts:view": [GET("/v1/portal/payouts")],
    "finance:billing:billing:view": [GET("/v1/portal/billing")],
    "finance:billing:billing:plan": [SEND("patch", "/v1/portal/billing/plan", { packageId: "" })],
    "finance:billing:billing:addons": [SEND("post", "/v1/portal/billing/addons/integrations", {})],
    "finance:billing:billing:pay": [SEND("post", `/v1/portal/billing/invoices/${f.invoice ?? "none"}/checkout`, {})],
    "organization:profile:profile:view": UI("Organization Profile is read by every member (the API serves it to all); the page follows this key."),
    "organization:profile:profile:edit": [SEND("patch", "/v1/portal/organization", { website: "not a url" })],
    "organization:team:team:view": [GET("/v1/portal/organization/invitations")],
    "organization:team:team:create": [SEND("post", "/v1/portal/organization/agents", {})],
    "organization:team:team:edit": [SEND("patch", `/v1/portal/organization/agents/${f.agent}`, { title: "Matrix" })],
    "organization:team:team:suspend": [SEND("patch", `/v1/portal/organization/agents/${f.agent}`, { status: "active" })],
    "organization:team:invitations:create": [SEND("post", "/v1/portal/organization/invitations", {})],
    "organization:team:invitations:delete": f.invitation ? [SEND("delete", `/v1/portal/organization/invitations/${f.invitation}`)] : NONE("Could not create an invitation."),
    "organization:roles:roles:view": [GET("/v1/portal/roles")],
    "organization:roles:roles:create": [SEND("post", "/v1/portal/roles", { name: "", permissions: [] })],
    "organization:roles:roles:edit": [SEND("patch", `/v1/portal/roles/${f.role}`, { name: f.roleName })],
    "organization:roles:roles:delete": [SEND("delete", `/v1/portal/roles/${f.roleToDelete}`)],
    "organization:roles:roles:assign": [SEND("patch", `/v1/portal/roles/members/${f.thirdMember}`, { roleId: "default:viewer" })],
    "organization:categories:categories:view": [GET("/v1/portal/category-requests")],
    "organization:categories:categories:request": [SEND("post", "/v1/portal/category-requests", {})],
    "organization:integrations:integrations:view": [GET("/v1/portal/integrations")],
    "organization:integrations:api-keys:create": [SEND("post", "/v1/portal/integrations/credentials", {})],
    "organization:integrations:api-keys:edit": f.credential ? [SEND("patch", `/v1/portal/integrations/credentials/${f.credential}`, {})] : NONE("Could not create an API key."),
    "organization:integrations:api-keys:delete": f.credential ? [SEND("delete", `/v1/portal/integrations/credentials/${f.credentialToDelete ?? f.credential}`)] : NONE("Could not create an API key."),
    "organization:integrations:webhooks:create": [SEND("post", "/v1/portal/webhooks", {})],
    "organization:integrations:webhooks:edit": f.webhook ? [SEND("patch", `/v1/portal/webhooks/${f.webhook}`, {})] : NONE("Could not create a webhook."),
    "organization:integrations:webhooks:delete": f.webhook ? [SEND("delete", `/v1/portal/webhooks/${f.webhook}`)] : NONE("Could not create a webhook."),
    "organization:integrations:lead-feeds:create": [SEND("post", "/v1/portal/lead-feed-tokens", {})],
    "organization:integrations:lead-feeds:delete": f.feedToken ? [SEND("delete", `/v1/portal/lead-feed-tokens/${f.feedToken}`)] : NONE("Could not create a lead feed address."),
    "organization:integrations:lead-feeds:export": [GET("/v1/portal/leads/export.csv")],
  };
  return table[key] ?? NONE("Not mapped in this test.");
}

function categoryProbes(type, page, row, action) {
  if (type === "real-estate-developments") return developmentProbes(page, row, action);
  const L = f.listings[type] ?? {};
  const lead = f.leads[type];
  if (page === "dashboard") {
    return action === "view"
      ? UI("The category Dashboard page opens with this key; its figures come from the listings, which follow Listings → View.")
      : UI("The category Dashboard's figures: own or the whole company.");
  }
  if (page === "listings") {
    if (!L.a) return NONE("No listing in this category for the company.");
    if (row === "listings") {
      return {
        view: [GET(`/v1/portal/listings/${L.a}`)],
        create: [SEND("post", "/v1/portal/listings", { category: type })],
        edit: [SEND("patch", `/v1/portal/listings/${L.a}`, { title: L.title })],
        delete: [SEND("delete", `/v1/portal/listings/${L.c}`, { reason: "Matrix" })],
        export: UI("The listings export is built in the browser."),
        all: [GET(`/v1/portal/listings/${L.a}`)],
      }[action];
    }
    if (row === "media") return [SEND("patch", `/v1/media/listings/${L.a}/media/reorder`, { order: ["0"] })];
    if (row === "assign") return [SEND("patch", `/v1/portal/listings/${L.a}`, { agentId: f.otherAgent })];
    return {
      submit: [SEND("patch", `/v1/portal/listings/${L.b}/status`, { status: "pending_review" })],
      offline: [SEND("patch", `/v1/portal/listings/${L.b}/status`, { status: "withdrawn" })],
      sold: [SEND("patch", `/v1/portal/listings/${L.b}/status`, { status: "sold" })],
      restore: [SEND("patch", `/v1/portal/listings/${L.c}/status`, { status: "draft" })],
    }[action];
  }
  if (!lead) return NONE("No lead in this category for the company.");
  if (row === "leads") {
    return {
      view: [GET(`/v1/portal/leads/${lead}`)],
      create: [SEND("post", "/v1/portal/leads", { category: f.frontendId[type], name: "Matrix Lead", email: "matrix.lead@example.test" })],
      edit: [SEND("patch", `/v1/portal/leads/${lead}`, { priority: "normal" })],
      export: NONE("There is no per-category lead export; the company-wide export is API & Integrations → Lead feeds and export → Export."),
      all: [GET(`/v1/portal/leads/${lead}`)],
    }[action];
  }
  if (row === "notes") {
    return action === "create"
      ? [SEND("post", `/v1/portal/leads/${lead}/notes`, { body: "Matrix note" })]
      : [SEND("delete", `/v1/portal/leads/${lead}/notes/${f.notes[type] ?? "none"}`)];
  }
  if (row === "viewings") return [SEND("post", `/v1/portal/leads/${lead}/viewings`, { scheduledStart: "2027-01-15T10:00:00.000Z" })];
  return [SEND("patch", `/v1/portal/leads/${lead}`, { ownerAgentId: f.otherAgent })];
}

function developmentProbes(page, row, action) {
  const D = f.development;
  if (page === "dashboard") return UI("The Developments Dashboard page opens with this key.");
  if (page === "leads") {
    const lead = f.leads["real-estate-developments"];
    if (!lead) return NONE("No development lead for the company.");
    if (row === "leads") {
      return {
        view: [GET(`/v1/portal/leads/${lead}`)],
        create: [SEND("post", "/v1/portal/leads", { category: "realEstateDevelopment", name: "Matrix Lead", email: "matrix.dev@example.test" })],
        edit: [SEND("patch", `/v1/portal/leads/${lead}`, { priority: "normal" })],
        export: NONE("There is no per-category lead export."),
        all: [GET(`/v1/portal/leads/${lead}`)],
      }[action];
    }
    if (row === "notes") return action === "create" ? [SEND("post", `/v1/portal/leads/${lead}/notes`, { body: "Matrix note" })] : [SEND("delete", `/v1/portal/leads/${lead}/notes/${f.notes["real-estate-developments"] ?? "none"}`)];
    if (row === "viewings") return [SEND("post", `/v1/portal/leads/${lead}/viewings`, { scheduledStart: "2027-01-15T10:00:00.000Z" })];
    return [SEND("patch", `/v1/portal/leads/${lead}`, { ownerAgentId: f.otherAgent })];
  }
  if (!D) return NONE("No development for the company.");
  if (row === "listings") {
    return {
      view: [GET(`/v1/portal/developments/${D}`)],
      create: [SEND("post", "/v1/portal/developments", {})],
      edit: [SEND("patch", `/v1/portal/developments/${D}`, {})],
      all: NONE("Developments are not limited to a member's own: the company's developments show to anyone with Developments → View."),
    }[action];
  }
  if (row === "media") return [SEND("post", `/v1/media/developments/${D}/links`, {})];
  return [SEND("patch", `/v1/portal/developments/${D}`, { submit: true })];
}

/* ------------------------------------------------------------------------ */

async function makeMember(name) {
  const email = `pmatrix-${name}-${Date.now()}@example.test`;
  const user = await execute(
    `INSERT INTO users (public_id, email, email_normalized, password_hash, password_updated_at, status, first_name, last_name, display_name, email_verified_at, created_at)
     VALUES (?, ?, ?, ?, NOW(3), 'active', 'Matrix', ?, ?, NOW(3), NOW(3))`,
    [ulid(), email, email, await hashPassword(PASSWORD), name, `Matrix ${name}`]
  );
  const role = await execute("INSERT INTO account_roles (public_id, account_id, name, based_on) VALUES (?, ?, ?, 'manager')", [ulid(), f.accountId, `Matrix ${name} ${Date.now()}`]);
  const member = await execute(
    "INSERT INTO account_members (account_id, user_id, role, account_role_id, status, joined_at) VALUES (?, ?, 'manager', ?, 'active', NOW(3))",
    [f.accountId, user.insertId, role.insertId]
  );
  const c = client();
  await c.login(email, PASSWORD);
  // Reading the session issues the CSRF token later writes need.
  const session = await c.get("/v1/auth/session");
  c.csrfToken = session.body?.data?.csrfToken ?? c.csrfToken;
  members[name] = { userId: user.insertId, roleId: role.insertId, memberId: member.insertId, client: c };
}

async function setKeys(name, keys) {
  await execute("DELETE FROM account_role_permissions WHERE role_id = ?", [members[name].roleId]);
  for (const key of keys) await execute("INSERT INTO account_role_permissions (role_id, permission_key) VALUES (?, ?)", [members[name].roleId, key]);
}

/**
 * Through: not refused for permission. A 403 with a business code (an add-on the plan does not
 * offer, a step-up) means the permission check passed and something else stopped it.
 */
const through = (response) => !(response.status === 401 || response.status === 404 || (response.status === 403 && (response.body?.error?.code ?? "FORBIDDEN") === "FORBIDDEN"));
const refused = (response) => response.status === 403 || response.status === 404;
const total = (response) => Number(response.body?.data?.summary?.activeListings?.value ?? response.body?.pageInfo?.total ?? (Array.isArray(response.body?.data) ? response.body.data.length : NaN));

async function call(c, probe) {
  if (probe.method === "get") return c.get(probe.path, probe.query);
  return c.send(probe.method, probe.path, probe.body ?? {});
}

describe.skipIf(!ENABLED)("client portal permissions, one key at a time", () => {
  beforeAll(async () => {
    await ensureTestPassword(PASSWORD);
    const account = await findPortalOwner();
    f.accountId = account.account_id;
    f.organizationId = account.organization_id;
    await owner.login(account.email, PASSWORD);
    const session = await owner.get("/v1/auth/session");
    owner.csrfToken = session.body?.data?.csrfToken ?? owner.csrfToken;
    f.frontendId = Object.fromEntries(CATEGORY_DEFINITIONS.map((definition) => [definition.listingType, definition.frontendId]));

    // Every category approved for the company.
    for (const definition of CATEGORY_DEFINITIONS) {
      const has = await queryOne("SELECT id FROM account_category_access WHERE account_id = ? AND category_id = ?", [f.accountId, definition.rootId]);
      if (has) await execute("UPDATE account_category_access SET status = 'approved' WHERE id = ?", [has.id]);
      else await execute("INSERT INTO account_category_access (account_id, category_id, status, requested_at, reviewed_at) VALUES (?, ?, 'approved', NOW(3), NOW(3))", [f.accountId, definition.rootId]);
    }
    await execute("UPDATE accounts SET seller_type = 'developer' WHERE id = ?", [f.accountId]).catch(() => {});

    // Three listings per category, none of them the test members' own.
    f.listings = {};
    for (const type of TYPES.filter((entry) => entry !== "real-estate-developments")) {
      const rootId = CATEGORY_DEFINITIONS.find((definition) => definition.listingType === type).rootId;
      let rows = await query("SELECT id, public_id, title FROM listings WHERE account_id = ? AND root_category_id = ? AND deleted_at IS NULL AND status = 'active' ORDER BY id LIMIT 3", [f.accountId, rootId]);
      if (rows.length < 3) {
        const moved = await query("SELECT id FROM listings WHERE account_id <> ? AND root_category_id = ? AND deleted_at IS NULL AND status = 'active' ORDER BY id LIMIT ?", [f.accountId, rootId, 3 - rows.length]);
        for (const entry of moved) {
          await execute("UPDATE listings SET account_id = ?, organization_id = ?, agent_id = NULL, created_by_user_id = NULL WHERE id = ?", [f.accountId, f.organizationId, entry.id]);
        }
        rows = await query("SELECT id, public_id, title FROM listings WHERE account_id = ? AND root_category_id = ? AND deleted_at IS NULL AND status = 'active' ORDER BY id LIMIT 3", [f.accountId, rootId]);
      }
      f.listings[type] = { a: rows[0]?.public_id, b: rows[1]?.public_id, c: rows[2]?.public_id, title: rows[0]?.title };
    }

    // A lead per category, owned by the company, and a note on it to delete.
    f.leads = {};
    f.notes = {};
    for (const definition of CATEGORY_DEFINITIONS) {
      let lead = await queryOne("SELECT id, public_id FROM leads WHERE organization_id = ? AND root_category_id = ? AND deleted_at IS NULL ORDER BY id LIMIT 1", [f.organizationId, definition.rootId]);
      if (!lead) {
        lead = await queryOne("SELECT id, public_id FROM leads WHERE deleted_at IS NULL AND (organization_id IS NULL OR organization_id <> ?) ORDER BY id DESC LIMIT 1", [f.organizationId]);
        if (lead) await execute("UPDATE leads SET organization_id = ?, account_id = ?, root_category_id = ?, primary_listing_id = NULL, project_id = NULL, owner_agent_id = NULL WHERE id = ?", [f.organizationId, f.accountId, definition.rootId, lead.id]);
      } else {
        await execute("UPDATE leads SET owner_agent_id = NULL, primary_listing_id = NULL WHERE id = ?", [lead.id]);
      }
      f.leads[definition.listingType] = lead?.public_id;
    }
    for (const [type, lead] of Object.entries(f.leads)) {
      if (!lead) continue;
      const note = await owner.send("post", `/v1/portal/leads/${lead}/notes`, { body: "Matrix note to delete" });
      const detail = await owner.get(`/v1/portal/leads/${lead}`);
      f.notes[type] = note.body?.data?.id ?? detail.body?.data?.notes?.[0]?.id ?? null;
    }

    // A development of the company's own.
    let development = await queryOne("SELECT id, public_id FROM projects WHERE organization_id = ? AND deleted_at IS NULL LIMIT 1", [f.organizationId]);
    if (!development) {
      development = await queryOne("SELECT id, public_id FROM projects WHERE deleted_at IS NULL ORDER BY id LIMIT 1");
      if (development) await execute("UPDATE projects SET organization_id = ? WHERE id = ?", [f.organizationId, development.id]);
    }
    f.development = development?.public_id ?? null;
    // Two agents of the company's own: one to edit, one to assign listings and leads to.
    for (const name of ["One", "Two"]) {
      await execute(
        "INSERT INTO agents (public_id, organization_id, first_name, last_name, display_name, slug, status) VALUES (?, ?, 'Matrix', ?, ?, ?, 'active')",
        [ulid(), f.organizationId, name, `Matrix ${name}`, `matrix-${name.toLowerCase()}-${Date.now()}`]
      );
    }
    f.agent = (await queryOne("SELECT public_id FROM agents WHERE organization_id = ? AND deleted_at IS NULL AND display_name = 'Matrix One' ORDER BY id DESC LIMIT 1", [f.organizationId]))?.public_id;
    f.otherAgent = (await queryOne("SELECT public_id FROM agents WHERE organization_id = ? AND deleted_at IS NULL AND display_name = 'Matrix Two' ORDER BY id DESC LIMIT 1", [f.organizationId]))?.public_id;
    f.inquiry = (await queryOne("SELECT public_id FROM inquiries WHERE (account_id = ? OR organization_id = ?) AND deleted_at IS NULL ORDER BY id LIMIT 1", [f.accountId, f.organizationId]))?.public_id;
    f.booking = (await queryOne("SELECT public_id FROM bookings WHERE (account_id = ? OR organization_id = ?) AND deleted_at IS NULL ORDER BY id LIMIT 1", [f.accountId, f.organizationId]))?.public_id;
    f.offer = (await queryOne("SELECT public_id FROM offers WHERE (account_id = ? OR organization_id = ?) AND deleted_at IS NULL ORDER BY id LIMIT 1", [f.accountId, f.organizationId]))?.public_id;
    f.review = (await queryOne("SELECT public_id FROM reviews WHERE organization_id = ? ORDER BY id LIMIT 1", [f.organizationId]))?.public_id;
    f.invoice = (await queryOne("SELECT public_id FROM invoices WHERE account_id = ? ORDER BY id DESC LIMIT 1", [f.accountId]).catch(() => null))?.public_id;
    f.enquiry = (await queryOne("SELECT public_id FROM conversations WHERE kind = 'enquiry' AND (account_id = ? OR organization_id = ?) LIMIT 1", [f.accountId, f.organizationId]))?.public_id;

    // Records the owner makes for the edit and delete permissions.
    // The plan's seats may be full, so the invitation to cancel is made directly.
    const invitationId = ulid();
    const inviteEmail = `pmatrix-invite-${Date.now()}@example.test`;
    await execute(
      `INSERT INTO team_invitations (public_id, account_id, organization_id, email, email_normalized, role, token_hash, status, expires_at)
       VALUES (?, ?, ?, ?, ?, 'agent', ?, 'pending', DATE_ADD(NOW(3), INTERVAL 7 DAY))`,
      [invitationId, f.accountId, f.organizationId, inviteEmail, inviteEmail, invitationId.padEnd(64, "0")]
    );
    const invitation = { status: 201 };
    f.invitation = invitationId;
    const credential = await owner.send("post", "/v1/portal/integrations/credentials", { name: `Matrix key ${Date.now()}`, scopes: ["listings:write"] });
    f.credential = credential.body?.data?.id ?? credential.body?.data?.client?.id ?? null;
    const webhook = await owner.send("post", "/v1/portal/webhooks", { name: "Matrix hook", url: "https://example.com/matrix", events: ["lead.created"] });
    f.webhook = webhook.body?.data?.id ?? null;
    const token = await owner.send("post", "/v1/portal/lead-feed-tokens", { name: "Matrix feed" });
    f.feedToken = token.body?.data?.id ?? null;
    f.setupNotes = {
      invitation: invitation.status, credential: credential.status, webhook: webhook.status, token: token.status,
    };
    const role = await owner.send("post", "/v1/portal/roles", { name: `Matrix spare ${Date.now()}`, permissions: ["main:dashboard:dashboard:view"] });
    f.role = role.body?.data?.id;
    f.roleName = role.body?.data?.name;
    const empty = await owner.send("post", "/v1/portal/roles", { name: `Matrix empty ${Date.now()}`, permissions: [] });
    f.roleToDelete = empty.body?.data?.id;

    await makeMember("with");
    await makeMember("without");
    await makeMember("third");
    f.thirdMember = `mem_${members.third.memberId}`;
  });

  afterAll(async () => {
    if (process.env.PERMISSION_REPORT) writeFileSync(process.env.PERMISSION_REPORT, JSON.stringify({ surface: "portal", setup: f.setupNotes, results }, null, 2));
    for (const member of Object.values(members)) {
      await execute("DELETE FROM user_sessions WHERE user_id = ?", [member.userId]);
      await execute("DELETE FROM account_members WHERE user_id = ?", [member.userId]);
      await execute("DELETE FROM users WHERE id = ?", [member.userId]);
      await execute("DELETE FROM account_roles WHERE id = ?", [member.roleId]);
    }
    await closePool();
  });

  for (const key of KEYS) {
    it(key, async () => {
      const probes = probesFor(key);
      if (probes.ui) { results.push({ key, status: "ui", note: probes.ui }); return; }
      if (probes.none) { results.push({ key, status: "no-api", note: probes.none }); return; }
      await setKeys("with", KEYS);
      await setKeys("without", KEYS.filter((other) => other !== key));
      if (probes.count) {
        const yes = await call(members.with.client, probes.count);
        const no = await call(members.without.client, probes.count);
        const pass = yes.status === 200 && no.status === 200 && total(yes) > total(no);
        results.push({ key, status: pass ? "pass" : "fail", probes: [{ call: `GET ${probes.count.path} (records seen)`, with: `${yes.status} · ${total(yes)}`, without: `${no.status} · ${total(no)}`, withOk: yes.status === 200, withoutOk: total(yes) > total(no) }] });
        expect(pass).toBe(true);
        return;
      }
      const rows = [];
      for (const probe of probes) {
        // "without" first, so nothing "with" changes (an agent assigned, a record archived) can
        // make the second call a no-op.
        const no = await call(members.without.client, probe);
        const yes = await call(members.with.client, probe);
        rows.push({
          call: `${probe.method.toUpperCase()} ${probe.path}${probe.query ? `?${new URLSearchParams(probe.query)}` : ""}`,
          with: yes.status, withCode: yes.body?.error?.code ?? null,
          without: no.status, withoutCode: no.body?.error?.code ?? null,
          withOk: through(yes), withoutOk: refused(no),
        });
      }
      const pass = rows.every((entry) => entry.withOk && entry.withoutOk);
      results.push({ key, status: pass ? "pass" : "fail", probes: rows });
      expect(pass, JSON.stringify(rows)).toBe(true);
    });
  }
});
