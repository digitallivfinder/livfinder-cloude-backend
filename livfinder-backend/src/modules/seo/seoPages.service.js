import sanitizeHtml from "sanitize-html";
import { execute, query, queryOne, queryValue } from "../../db/query.js";
import { AppError } from "../../utils/errors.js";
import { jsonField } from "../../serializers/primitives.js";

/**
 * Admin "SEO → Pages" (SEO plan, phase 6): hand-written SEO for one public URL, stored in
 * `seo_page_overrides` (0087). Every field is optional; an empty one keeps the page's generated
 * value. The website reads an override through `/v1/public/seo-overrides?path=`, cached by the
 * public cache and invalidated by the `seo_` tables' writes (cacheTags.js).
 */

/** Only paths the website serves itself: no host, query, fragment or trailing slash. */
export function normalizeSeoPath(value) {
  let path = String(value ?? "").trim();
  try {
    if (/^https?:\/\//i.test(path)) path = new URL(path).pathname;
  } catch {
    return null;
  }
  path = path.split(/[?#]/)[0].replace(/\/{2,}/g, "/").toLowerCase();
  if (!path.startsWith("/")) path = `/${path}`;
  if (path.length > 1) path = path.replace(/\/+$/, "");
  if (path.length > 500 || !/^\/[a-z0-9\-/_.~%]*$/.test(path)) return null;
  // Private areas are never indexed, whatever an override says.
  if (/^\/(admin|portal|v1|api|og)(\/|$)/.test(path)) return null;
  return path;
}

// The intro is shown on the page: a short paragraph or two with links and emphasis, nothing more.
const INTRO_HTML = {
  allowedTags: ["p", "br", "strong", "b", "em", "i", "a", "ul", "ol", "li"],
  allowedAttributes: { a: ["href"] },
  allowedSchemes: ["http", "https", "mailto"],
};

export const sanitizeIntro = (value) => {
  const clean = sanitizeHtml(String(value ?? ""), INTRO_HTML).trim();
  return clean.replace(/<[^>]*>/g, "").trim() ? clean : null;
};

const cleanFaq = (faq) =>
  (Array.isArray(faq) ? faq : [])
    .map((item) => ({ question: String(item?.question ?? "").trim(), answer: String(item?.answer ?? "").trim() }))
    .filter((item) => item.question && item.answer);

const keywordList = (value) =>
  String(value ?? "")
    .split(",")
    .map((keyword) => keyword.trim())
    .filter(Boolean);

function serialize(row, { admin = false } = {}) {
  if (!row) return null;
  const base = {
    path: row.path,
    title: row.title || null,
    description: row.description || null,
    h1: row.h1 || null,
    keywords: keywordList(row.keywords),
    ogImage: row.og_image_url || null,
    introHtml: row.intro_html || null,
    faq: cleanFaq(jsonField(row.faq, [])),
    noindex: Boolean(row.noindex),
  };
  if (!admin) return base;
  return {
    ...base,
    id: String(row.id),
    keywords: row.keywords || "",
    active: Boolean(row.is_active),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    updatedBy: row.updated_by_name || null,
  };
}

/** The live override for one path, or null. */
export async function seoOverrideForPath(path) {
  const normalized = normalizeSeoPath(path);
  if (!normalized) return null;
  const row = await queryOne("SELECT * FROM seo_page_overrides WHERE path = ? AND is_active = 1 LIMIT 1", [normalized]);
  return serialize(row);
}

/** Paths an override keeps out of search engines — the sitemaps leave them out. */
export async function noindexOverridePaths() {
  const rows = await query("SELECT path FROM seo_page_overrides WHERE is_active = 1 AND noindex = 1", []);
  return new Set(rows.map((row) => row.path));
}

export async function listSeoPages({ search = "", page = 1, pageSize = 20 } = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const conditions = [];
  const params = [];
  if (search) {
    conditions.push("(o.path LIKE ? OR o.title LIKE ? OR o.h1 LIKE ?)");
    params.push(`%${search}%`, `%${search}%`, `%${search}%`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const [rows, total] = await Promise.all([
    query(
      `SELECT o.*, u.display_name AS updated_by_name
         FROM seo_page_overrides o LEFT JOIN users u ON u.id = o.updated_by_user_id
         ${where} ORDER BY o.updated_at DESC, o.id DESC LIMIT ${safeSize} OFFSET ${(safePage - 1) * safeSize}`,
      params
    ),
    queryValue(`SELECT COUNT(*) FROM seo_page_overrides o ${where}`, params),
  ]);
  return {
    items: rows.map((row) => serialize(row, { admin: true })),
    total: Number(total || 0),
    page: safePage,
    pageSize: safeSize,
    totalPages: Math.max(1, Math.ceil(Number(total || 0) / safeSize)),
  };
}

export async function getSeoPage(id) {
  const row = await queryOne(
    `SELECT o.*, u.display_name AS updated_by_name
       FROM seo_page_overrides o LEFT JOIN users u ON u.id = o.updated_by_user_id WHERE o.id = ? LIMIT 1`,
    [id]
  );
  if (!row) throw AppError.notFound("That page override was not found.");
  return serialize(row, { admin: true });
}

function columnsFrom(payload) {
  const columns = {};
  const text = (value) => (value === undefined ? undefined : String(value ?? "").trim() || null);
  if (payload.title !== undefined) columns.title = text(payload.title);
  if (payload.description !== undefined) columns.description = text(payload.description);
  if (payload.h1 !== undefined) columns.h1 = text(payload.h1);
  if (payload.keywords !== undefined) columns.keywords = keywordList(payload.keywords).join(", ") || null;
  if (payload.ogImage !== undefined) columns.og_image_url = text(payload.ogImage);
  if (payload.introHtml !== undefined) columns.intro_html = payload.introHtml ? sanitizeIntro(payload.introHtml) : null;
  if (payload.faq !== undefined) {
    const faq = cleanFaq(payload.faq);
    columns.faq = faq.length ? JSON.stringify(faq) : null;
  }
  if (payload.noindex !== undefined) columns.noindex = payload.noindex ? 1 : 0;
  if (payload.active !== undefined) columns.is_active = payload.active ? 1 : 0;
  return columns;
}

function pathOrThrow(value) {
  const path = normalizeSeoPath(value);
  if (!path) throw new AppError("Enter a public page path such as /real-estate/uae/dubai.", { status: 422, code: "INVALID_PATH" });
  return path;
}

export async function createSeoPage({ payload, userId }) {
  const path = pathOrThrow(payload.path);
  if (await queryValue("SELECT id FROM seo_page_overrides WHERE path = ? LIMIT 1", [path])) {
    throw new AppError("That page already has an override — edit it instead.", { status: 409, code: "DUPLICATE_PATH" });
  }
  const columns = { path, ...columnsFrom(payload), updated_by_user_id: userId ?? null };
  const names = Object.keys(columns);
  const result = await execute(
    `INSERT INTO seo_page_overrides (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    names.map((name) => columns[name])
  );
  return getSeoPage(result.insertId);
}

export async function updateSeoPage({ id, payload, userId }) {
  const existing = await queryOne("SELECT id FROM seo_page_overrides WHERE id = ? LIMIT 1", [id]);
  if (!existing) throw AppError.notFound("That page override was not found.");
  const columns = columnsFrom(payload);
  if (payload.path !== undefined) {
    columns.path = pathOrThrow(payload.path);
    if (await queryValue("SELECT id FROM seo_page_overrides WHERE path = ? AND id <> ? LIMIT 1", [columns.path, id])) {
      throw new AppError("Another override already covers that page.", { status: 409, code: "DUPLICATE_PATH" });
    }
  }
  columns.updated_by_user_id = userId ?? null;
  const names = Object.keys(columns);
  await execute(`UPDATE seo_page_overrides SET ${names.map((name) => `${name} = ?`).join(", ")} WHERE id = ?`, [
    ...names.map((name) => columns[name]),
    id,
  ]);
  return getSeoPage(id);
}

export async function deleteSeoPage(id) {
  const result = await execute("DELETE FROM seo_page_overrides WHERE id = ?", [id]);
  if (!result.affectedRows) throw AppError.notFound("That page override was not found.");
  return { id: String(id), deleted: true };
}
