import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../middleware/errors.js";
import { validate, q } from "../../middleware/validation.js";
import { writeLimiter } from "../../middleware/rateLimit.js";
import { detailResponse } from "../../utils/http.js";
import { SMART_SEARCH_CATEGORIES, logSearch, suggest } from "./suggest.service.js";

/**
 * The smart search box (docs/plans/2026-12-03-smart-search.md), under /v1/public/search.
 * The suggest GET goes through the public response cache like every public read.
 */
const router = Router();

const purpose = z.enum(["sale", "rent"]).optional();
const country = z.string().regex(/^[a-z0-9-]{2,80}$/).optional();
// Longer text is accepted and read up to 120 characters, so a long paste never fails.
const text = z.string().max(500).optional().default("");
const category = z.enum(SMART_SEARCH_CATEGORIES).optional().default("real-estate");

const suggestQuery = z.object({ q: text, purpose, country, category });

router.get(
  "/suggest",
  validate({ query: suggestQuery }),
  asyncHandler(async (req, res) => {
    const params = q(req);
    res.json(detailResponse(await suggest({ q: params.q, purpose: params.purpose || null, country: params.country || null, category: params.category })));
  })
);

const logBody = z.object({
  q: z.string().min(1).max(500),
  source: z.enum(["homepage", "results", "countries"]),
  purpose,
  country,
  category,
  resultCount: z.number().int().min(0).max(10_000_000).optional(),
});

router.post(
  "/log",
  writeLimiter,
  validate({ body: logBody }),
  asyncHandler(async (req, res) => {
    const body = req.body;
    await logSearch({ q: body.q, source: body.source, purpose: body.purpose || null, country: body.country || null, resultCount: body.resultCount ?? null, category: body.category });
    res.status(204).end();
  })
);

export default router;
