import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SECRET = "s".repeat(16) + "e".repeat(16) + "-website-server";

/** Loads the limiters against an env with limits small enough to trip in a test. */
async function load({ secret = SECRET } = {}) {
  vi.resetModules();
  vi.doMock("../../src/config/env.js", () => {
    const env = {
      isTest: false,
      RATE_LIMIT_WINDOW_MS: 60_000,
      RATE_LIMIT_MAX: 2,
      SESSION_RATE_LIMIT_MAX: 2,
      AUTH_RATE_LIMIT_MAX: 2,
      LIVFINDER_SERVER_API_SECRET: secret,
    };
    return { default: env, env };
  });
  return import("../../src/middleware/rateLimit.js");
}

function appWith(limiter) {
  const app = express();
  app.use(limiter);
  app.get("/v1/public/listings", (req, res) => res.json({ data: [] }));
  app.get("/v1/auth/session", (req, res) => res.json({ data: null }));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: { code: error.code } }));
  return app;
}

async function statuses(app, path, headers = {}, count = 4) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const response = await request(app).get(path).set(headers);
    out.push(response.status);
  }
  return out;
}

afterEach(() => {
  vi.doUnmock("../../src/config/env.js");
});

describe("isTrustedServerRequest", () => {
  it("accepts only the exact configured secret", async () => {
    const { isTrustedServerRequest, SERVER_KEY_HEADER } = await load();
    const req = (value) => ({ headers: value === undefined ? {} : { [SERVER_KEY_HEADER]: value } });
    expect(isTrustedServerRequest(req(SECRET))).toBe(true);
    expect(isTrustedServerRequest(req(`${SECRET}x`))).toBe(false);
    expect(isTrustedServerRequest(req(SECRET.slice(0, -1)))).toBe(false);
    expect(isTrustedServerRequest(req(""))).toBe(false);
    expect(isTrustedServerRequest(req(undefined))).toBe(false);
    // A repeated header arrives as an array; it is never trusted.
    expect(isTrustedServerRequest(req([SECRET, SECRET]))).toBe(false);
  });

  it("exempts nobody when the secret is unset or too short", async () => {
    const { isTrustedServerRequest, SERVER_KEY_HEADER } = await load({ secret: null });
    expect(isTrustedServerRequest({ headers: { [SERVER_KEY_HEADER]: SECRET } })).toBe(false);
    expect(isTrustedServerRequest({ headers: { [SERVER_KEY_HEADER]: "" } }, "")).toBe(false);
    expect(isTrustedServerRequest({ headers: { [SERVER_KEY_HEADER]: "short" } }, "short")).toBe(false);
    expect(isTrustedServerRequest({ headers: {} }, undefined)).toBe(false);
  });
});

describe("generalLimiter", () => {
  it("still limits ordinary callers", async () => {
    const { generalLimiter } = await load();
    expect(await statuses(appWith(generalLimiter), "/v1/public/listings")).toEqual([200, 200, 429, 429]);
  });

  it("lets the website's server through past the limit", async () => {
    const { generalLimiter, SERVER_KEY_HEADER } = await load();
    const app = appWith(generalLimiter);
    expect(await statuses(app, "/v1/public/listings", { [SERVER_KEY_HEADER]: SECRET }, 5)).toEqual([200, 200, 200, 200, 200]);
    // Trusted requests are not counted, so an ordinary caller from the same IP keeps its budget.
    expect(await statuses(app, "/v1/public/listings")).toEqual([200, 200, 429, 429]);
  });

  it("counts a wrong key like no key", async () => {
    const { generalLimiter, SERVER_KEY_HEADER } = await load();
    const app = appWith(generalLimiter);
    expect(await statuses(app, "/v1/public/listings", { [SERVER_KEY_HEADER]: "wrong-secret-of-a-decent-length-000000" })).toEqual([200, 200, 429, 429]);
  });

  it("behaves exactly as before when no secret is configured", async () => {
    const { generalLimiter, SERVER_KEY_HEADER } = await load({ secret: null });
    const app = appWith(generalLimiter);
    expect(await statuses(app, "/v1/public/listings", { [SERVER_KEY_HEADER]: SECRET })).toEqual([200, 200, 429, 429]);
  });
});

describe("sessionLimiter", () => {
  it("lets the website's server through and limits everyone else", async () => {
    const { sessionLimiter, SERVER_KEY_HEADER } = await load();
    const app = appWith(sessionLimiter);
    expect(await statuses(app, "/v1/auth/session", { [SERVER_KEY_HEADER]: SECRET })).toEqual([200, 200, 200, 200]);
    expect(await statuses(app, "/v1/auth/session")).toEqual([200, 200, 429, 429]);
  });
});

describe("authLimiter", () => {
  it("is never skipped by the server key", async () => {
    const { authLimiter, SERVER_KEY_HEADER } = await load();
    const app = appWith(authLimiter);
    expect(await statuses(app, "/v1/public/listings", { [SERVER_KEY_HEADER]: SECRET })).toEqual([200, 200, 429, 429]);
  });
});
