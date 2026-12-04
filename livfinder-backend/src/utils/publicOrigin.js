/**
 * The origin the browser actually used, for OAuth redirect URIs.
 *
 * The deployed website forwards `/v1/*` to the API (next.config.js rewrite), so the browser is on
 * the website's host while the API sees its own. A callback on the API's host would miss the
 * state cookie and leave the session on the wrong site, so behind a trusted proxy the forwarded
 * host wins. Google only accepts redirect URIs registered for the client, so a forged header gets
 * nowhere. Without TRUST_PROXY (local dev, where the browser calls the API directly) this is the
 * request's own host.
 */
export function publicOrigin(req) {
  const forwarded = req.app.get("trust proxy") ? String(req.get("x-forwarded-host") || "").split(",")[0].trim() : "";
  return `${req.protocol}://${forwarded || req.get("host")}`;
}
