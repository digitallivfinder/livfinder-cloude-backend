import { config as loadDotenv } from "dotenv";
import { z } from "zod";

loadDotenv();

const bool = (fallback) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((value) => {
      if (value === undefined || value === "") return fallback;
      if (typeof value === "boolean") return value;
      return ["1", "true", "yes", "on"].includes(value.toLowerCase());
    });

const int = (fallback) =>
  z
    .string()
    .optional()
    .transform((value) => (value === undefined || value === "" ? fallback : Number(value)))
    .pipe(z.number().int());

const csv = z
  .string()
  .optional()
  .transform((value) =>
    (value || "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
  );

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: int(4000),

  DB_HOST: z.string().default("127.0.0.1"),
  DB_PORT: int(3306),
  DB_USER: z.string().default("root"),
  DB_PASSWORD: z.string().default(""),
  DB_NAME: z.string().default("livfinder"),
  DB_SOCKET: z.string().optional().transform((value) => value || null),
  DB_CONNECTION_LIMIT: int(15),
  DB_CONNECT_TIMEOUT_MS: int(10000),

  
  FRONTEND_URL: z.string().default("http://localhost:3000"),
  // IndexNow (modules/seo/indexnow.jobs.js): off unless a key is set and the site URL is a public
  // https host. The website serves the same key at /indexnow-key.txt (frontend INDEXNOW_KEY).
  INDEXNOW_KEY: z.string().optional().transform((value) => value || null),
  INDEXNOW_SITE_URL: z.string().optional().transform((value) => value || null),
  LIVFINDER_ALLOWED_ORIGINS: csv,
  BODY_LIMIT: z.string().default("1mb"),
  TRUST_PROXY: bool(false),

  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),
  SESSION_COOKIE_NAME: z.string().default("livfinder_session"),
  SESSION_TTL_DAYS: int(30),
  CSRF_COOKIE_NAME: z.string().default("livfinder_csrf"),
  COOKIE_DOMAIN: z.string().optional().transform((value) => value || undefined),
  COOKIE_SAMESITE: z.enum(["lax", "strict", "none"]).default("lax"),

  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  LOCAL_STORAGE_PATH: z.string().default("./storage"),
  STORAGE_PUBLIC_BASE_URL: z.string().default("http://localhost:4000/media"),
  // The API's own /media route, which serves the generated placeholders for seeded CDN images.
  // Defaults to STORAGE_PUBLIC_BASE_URL on the local driver; set it on s3, where that is the bucket.
  API_MEDIA_BASE_URL: z.string().optional().transform((value) => value || null),
  // The CDN host the seeded catalogue's image URLs point at. When MEDIA_CDN_BASE_URL is set,
  // those URLs are served as-is; when it is empty the host does not exist in this environment
  // and the API substitutes a generated stand-in so the UI is not full of broken images.
  // Hosts the API is allowed to make outbound requests to (OAuth token and userinfo endpoints,
  // and any future webhook target). Comma-separated; empty means any public address, which is
  // still checked against private ranges. See utils/safeFetch.js.
  OUTBOUND_ALLOWED_HOSTS: z.string().optional().transform((value) => value || ""),
  // Upload scanning. "none" records `skipped` (the default, and honest about it); "clamav"
  // scans via clamd; "reject" additionally refuses an upload the scanner could not check.
  MALWARE_SCAN_DRIVER: z.enum(["none", "clamav", "reject"]).default("none"),
  CLAMAV_HOST: z.string().default("127.0.0.1"),
  CLAMAV_PORT: z.coerce.number().int().default(3310),
  CLAMAV_TIMEOUT_MS: z.coerce.number().int().default(15000),
  MEDIA_LEGACY_CDN_HOST: z.string().default("cdn.livfinder.com"),
  MEDIA_CDN_BASE_URL: z.string().optional().transform((value) => value || null),
  STORAGE_ENDPOINT: z.string().optional().transform((value) => value || null),
  STORAGE_REGION: z.string().optional().transform((value) => value || null),
  STORAGE_BUCKET: z.string().optional().transform((value) => value || null),
  STORAGE_ACCESS_KEY: z.string().optional().transform((value) => value || null),
  STORAGE_SECRET_KEY: z.string().optional().transform((value) => value || null),
  STORAGE_FORCE_PATH_STYLE: bool(false),

  MAIL_DRIVER: z.enum(["log", "smtp"]).default("log"),
  // The master switch for real email (owner, 2026-11-26): nothing leaves the system unless the
  // system is live. Real SMTP needs MAIL_DRIVER=smtp AND MAIL_LIVE=true; otherwise every email is
  // written to the mailbox and the log, whatever SMTP settings are present. Off by default — set it
  // on the production API only, at launch.
  MAIL_LIVE: bool(false),
  MAIL_FROM: z.string().default("no-reply@livfinder.com"),
  SMTP_HOST: z.string().optional().transform((value) => value || null),
  SMTP_PORT: int(587),
  SMTP_USER: z.string().optional().transform((value) => value || null),
  SMTP_PASSWORD: z.string().optional().transform((value) => value || null),
  // "true" forces TLS from the first byte (port 465); otherwise STARTTLS is used when offered.
  SMTP_SECURE: z.string().optional().transform((value) => (value ? ["1", "true", "yes"].includes(value.toLowerCase()) : null)),
  // The name shown beside MAIL_FROM in the inbox, and where replies to no-reply mail should go
  // (EMAIL_SUPPORT_ADDRESS when unset). Owner, 2026-11-24: LivFinder mail uses only the no-reply
  // sender and the support address — no other LivFinder addresses.
  MAIL_FROM_NAME: z.string().default("LivFinder"),
  MAIL_REPLY_TO: z.string().optional().transform((value) => value || null),
  // Where email images (the logo) are served from. FRONTEND_URL when unset.
  EMAIL_ASSET_BASE_URL: z.string().optional().transform((value) => value || null),
  // Printed in every email footer. No place: LivFinder is international (owner, 2026-11-24).
  EMAIL_LEGAL_NAME: z.string().default("LivFinder"),
  EMAIL_SUPPORT_ADDRESS: z.string().default("support@livfinder.com"),
  // Shared secret the mail provider's bounce and complaint webhook must send (?secret= or header).
  EMAIL_WEBHOOK_SECRET: z.string().optional().transform((value) => value || null),
  // The platform's own timezone: staff digests and anyone with no timezone of their own.
  EMAIL_DEFAULT_TIMEZONE: z.string().default("Asia/Dubai"),
  // "false" stops the email worker in this process (e.g. a second API instance).
  EMAIL_WORKER_ENABLED: z.string().optional().transform((value) => value !== "false"),

  PAYMENTS_DRIVER: z.enum(["mock", "stripe"]).default("mock"),
  STRIPE_SECRET_KEY: z.string().optional().transform((value) => value || null),
  STRIPE_WEBHOOK_SECRET: z.string().optional().transform((value) => value || null),
  STRIPE_PUBLISHABLE_KEY: z.string().optional().transform((value) => value || null),

  LOG_LEVEL: z.string().default("info"),
  RATE_LIMIT_WINDOW_MS: int(60000),
  RATE_LIMIT_MAX: int(300),
  // Session resolution has its own budget. Server-side rendering calls
  // `GET /v1/auth/session` once per page, so a visitor moving through the portal
  // spends the general read budget on identity checks alone — which is how a route
  // sweep exhausted it and turned every protected page into a 500.
  SESSION_RATE_LIMIT_MAX: int(1200),
  AUTH_RATE_LIMIT_MAX: int(10),
  // Shared with the website's server (frontend LIVFINDER_SERVER_API_SECRET, same value). Its
  // server-rendered pages all reach the API from the host's few egress IPs, so they would share
  // one visitor's read budget; a request carrying this secret in X-LivFinder-Server-Key skips the
  // general and session limiters. Empty (or under 32 characters) means no request is exempt.
  LIVFINDER_SERVER_API_SECRET: z.string().optional().transform((value) => value || null),
  PUBLIC_SITE_ORIGIN: z.string().default("https://livfinder.com"),

  // Redis response cache for the public API (src/cache). Empty REDIS_URL means no cache: every
  // request reads MySQL as before. See docs/redis-cache.md.
  REDIS_URL: z.string().optional().transform((value) => value || null),
  // Off under NODE_ENV=test unless switched on, so the suites always read the database.
  CACHE_ENABLED: z.union([z.boolean(), z.string()]).optional().transform((value) => {
    if (value === undefined || value === "") return null;
    if (typeof value === "boolean") return value;
    return ["1", "true", "yes", "on"].includes(value.toLowerCase());
  }),
  CACHE_PREFIX: z.string().default("lf"),
  // How long an entry is served as fresh. Writes invalidate entries straight away, so this only
  // bounds data that changes without a write going through the API (time-based expiry, raw SQL).
  CACHE_PUBLIC_TTL_SECONDS: int(300),
  // After that, how long the old copy may still be served while one request rebuilds it.
  CACHE_STALE_SECONDS: int(600),
  CACHE_MAX_ENTRY_BYTES: int(2 * 1024 * 1024),
  CACHE_COMMAND_TIMEOUT_MS: int(250),

  // Search index for the smart search box (docs/plans/2026-12-03-smart-search.md). Empty MEILI_URL
  // means no index: MySQL finds places and projects on its own, slower and without typo fixes.
  MEILI_URL: z.string().optional().transform((value) => (value ? value.replace(/\/+$/, "") : null)),
  MEILI_MASTER_KEY: z.string().optional().transform((value) => value || null),
  // A search the index has not answered by then is answered by MySQL instead.
  MEILI_TIMEOUT_MS: int(300),
  // How often changed places and projects are copied into the index.
  SEARCH_SYNC_SECONDS: int(30),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
    .join("\n");
  // Fail loudly at boot rather than at the first request that needs the value.
  throw new Error(`Invalid environment configuration:\n${issues}`);
}

export const env = Object.freeze({
  ...parsed.data,
  isProduction: parsed.data.NODE_ENV === "production",
  isTest: parsed.data.NODE_ENV === "test",
  // "smtp" only when the system is live; local, test and staging always log.
  mailDriver: parsed.data.MAIL_DRIVER === "smtp" && parsed.data.MAIL_LIVE === true ? "smtp" : "log",
  cacheEnabled: Boolean(parsed.data.REDIS_URL) && (parsed.data.CACHE_ENABLED ?? parsed.data.NODE_ENV !== "test"),
  allowedOrigins: parsed.data.LIVFINDER_ALLOWED_ORIGINS.length
    ? parsed.data.LIVFINDER_ALLOWED_ORIGINS
    : [parsed.data.FRONTEND_URL],
});

export default env;
