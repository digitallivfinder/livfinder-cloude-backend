import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminEmail, cleanupUsers, client, createDisposablePortalOwner, ensureTestPassword, execute, queryOne } from "../helpers/testApp.js";
import { closePool } from "../../src/db/pool.js";

/**
 * Currency, area unit and car mileage unit by the visitor's current country, and the account's own
 * distance choice (0093), which wins over location once made.
 */
const api = client();
const person = client();
let owner = null;

beforeAll(async () => {
  owner = await createDisposablePortalOwner({ prefix: "distance-unit" });
  await person.login(owner.email);
});

afterAll(async () => {
  if (owner) await cleanupUsers([owner.email]);
  await closePool();
});

describe("display options by country", () => {
  const defaults = async (country) => (await api.get("/v1/public/display-options", country ? { country } : undefined)).body.data.defaults;

  it("uses miles in the UK and US, km elsewhere and with no country", async () => {
    expect(await defaults("GB")).toMatchObject({ distanceUnit: "mi", fromCountry: true });
    expect(await defaults("US")).toMatchObject({ distanceUnit: "mi" });
    expect(await defaults("AE")).toMatchObject({ distanceUnit: "km", areaUnit: "sqft" });
    expect(await defaults("FR")).toMatchObject({ distanceUnit: "km", areaUnit: "sqm" });
    expect(await defaults(null)).toMatchObject({ distanceUnit: "km", fromCountry: false });
  });

  it("offers both distance units", async () => {
    const { data } = (await api.get("/v1/public/display-options", { country: "GB" })).body;
    expect(data.distanceUnits.map((unit) => unit.code)).toEqual(["km", "mi"]);
  });
});

describe("the account's own distance unit", () => {
  it("is empty until chosen, then saved and carried in the session", async () => {
    const before = await person.get("/v1/portal/settings/account");
    expect(before.status).toBe(200);
    expect(before.body.data.distanceUnit).toBeNull();

    // Before reading the session: GET /v1/auth/session issues a new CSRF token.
    const saved = await person.send("patch", "/v1/portal/settings/account", { distanceUnit: "mi" });
    expect(saved.status).toBe(200);
    expect(saved.body.data.distanceUnit).toBe("mi");
    expect((await person.send("patch", "/v1/portal/settings/account", { distanceUnit: "feet" })).status).toBe(422);
    expect((await person.get("/v1/auth/session")).body.data.user.preferences.distanceUnit).toBe("mi");
  });
});

describe("display choices for staff without a client account", () => {
  it("saves through /v1/auth/preferences, which the portal's account settings refuse", async () => {
    await ensureTestPassword("LivFinder!2026");
    const staff = client();
    const email = await adminEmail("super_admin");
    expect((await staff.login(email)).status).toBe(200);
    const user = await queryOne("SELECT id, preferred_distance_unit FROM users WHERE email = ?", [email]);
    try {
      expect((await staff.send("patch", "/v1/portal/settings/account", { distanceUnit: "mi" })).status).toBe(403);
      const saved = await staff.send("patch", "/v1/auth/preferences", { distanceUnit: "mi" });
      expect(saved.status).toBe(200);
      expect(saved.body.data.distanceUnit).toBe("mi");
      // Only the three display choices are accepted here.
      expect((await staff.send("patch", "/v1/auth/preferences", { timezone: "UTC" })).status).toBe(422);
    } finally {
      await execute("UPDATE users SET preferred_distance_unit = ? WHERE id = ?", [user.preferred_distance_unit, user.id]);
    }
  });
});
