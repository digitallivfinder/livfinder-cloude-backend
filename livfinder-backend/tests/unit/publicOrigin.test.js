import { describe, expect, it } from "vitest";
import { publicOrigin } from "../../src/utils/publicOrigin.js";

function request({ trustProxy, protocol = "https", host = "api.livfinder.com", headers = {} }) {
  const all = { host, ...headers };
  return { protocol, app: { get: () => trustProxy }, get: (name) => all[name.toLowerCase()] };
}

describe("publicOrigin (OAuth redirect URIs)", () => {
  it("uses the request's own host in local dev", () => {
    expect(publicOrigin(request({ trustProxy: false, protocol: "http", host: "localhost:4100" }))).toBe("http://localhost:4100");
  });

  it("uses the website's host when the website proxies /v1 to the API", () => {
    const req = request({ trustProxy: 1, headers: { "x-forwarded-host": "livfinder-web.vercel.app" } });
    expect(publicOrigin(req)).toBe("https://livfinder-web.vercel.app");
  });

  it("ignores a forwarded host when no proxy is trusted", () => {
    const req = request({ trustProxy: false, headers: { "x-forwarded-host": "evil.example" } });
    expect(publicOrigin(req)).toBe("https://api.livfinder.com");
  });
});
