import crypto from "node:crypto";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import env from "../config/env.js";
import { AppError } from "../utils/errors.js";

function handler(req, res, next) {
  next(AppError.tooManyRequests());
}

/** Sent only by the website's server-side API client, never by a browser. */
export const SERVER_KEY_HEADER = "x-livfinder-server-key";
const MIN_SERVER_SECRET_LENGTH = 32;

function digest(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

/**
 * Whether a request comes from the website's own server. Every page the website renders calls
 * the API from the hosting provider's few egress IPs, so without this all visitors and crawlers
 * share one IP's read budget and a busy minute answers 429 — which the page used to turn into a
 * 500. Both sides are hashed first so the constant-time compare sees equal lengths and the
 * secret's length is not leaked. No (or a too-short) configured secret exempts nobody.
 */
export function isTrustedServerRequest(req, secret = env.LIVFINDER_SERVER_API_SECRET) {
  if (typeof secret !== "string" || secret.length < MIN_SERVER_SECRET_LENGTH) return false;
  const supplied = req.headers?.[SERVER_KEY_HEADER];
  if (typeof supplied !== "string" || !supplied) return false;
  return crypto.timingSafeEqual(digest(supplied), digest(secret));
}

const shared = {
  standardHeaders: "draft-7",
  legacyHeaders: false,
  handler,
  // Tests would otherwise trip the limiter across cases.
  skip: () => env.isTest,
};

/**
 * The general read budget.
 *
 * Session resolution is deliberately excluded: it is counted by `sessionLimiter`
 * instead. Sharing one budget meant a visitor's identity checks competed with their
 * page reads, and a burst spent the allowance on `/v1/auth/session` alone.
 */
export const generalLimiter = rateLimit({
  ...shared,
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  limit: env.RATE_LIMIT_MAX,
  skip: (req) => env.isTest || req.path === "/v1/auth/session" || isTrustedServerRequest(req),
});

/**
 * Session resolution. One call per server-rendered page, so the budget is sized for
 * navigation rather than for writes. Exceeding it still returns 429 — never a 500 —
 * and the frontend degrades to a retry state.
 */
export const sessionLimiter = rateLimit({
  ...shared,
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  limit: env.SESSION_RATE_LIMIT_MAX,
  skip: (req) => env.isTest || isTrustedServerRequest(req),
});

/**
 * Login, signup, password reset. Keyed on the IP *and* the submitted email, so
 * one attacker cannot lock out an account for everyone by guessing at it, and
 * a distributed guess against one account is still counted together.
 */
export const authLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  limit: env.AUTH_RATE_LIMIT_MAX,
  keyGenerator: (req) => {
    const email = String(req.body?.email || "").toLowerCase().trim();
    return `${ipKeyGenerator(req.ip)}|${email}`;
  },
});

export const writeLimiter = rateLimit({
  ...shared,
  windowMs: 60 * 1000,
  limit: 60,
});

export const uploadLimiter = rateLimit({
  ...shared,
  windowMs: 60 * 1000,
  limit: 40,
});
