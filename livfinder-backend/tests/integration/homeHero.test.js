import { afterAll, describe, expect, it } from "vitest";
import { client, queryOne } from "../helpers/testApp.js";
import { closePool } from "../../src/db/pool.js";
import { resolveVisitorLocation } from "../../src/modules/public/visitorLocation.js";

/**
 * The homepage hero by the visitor's current location
 * (docs/plans/2026-12-03-hero-by-visitor-location.md): city → state → country → nearby →
 * region → anywhere, 3 per category, photos only. Read-only against whatever data is loaded.
 */
const api = client();
const LEVELS = ["city", "state", "country", "nearby", "region", "anywhere"];

afterAll(async () => {
  await closePool();
});

const idOf = async (sql, params) => Number((await queryOne(sql, params))?.id ?? 0) || null;

describe("visitor location", () => {
  it("matches Dubai to its emirate and city, with the GCC as nearby and Western Asia as region", async () => {
    const location = await resolveVisitorLocation({ country: "ae", region: "du", city: "Dubai" });
    const uae = await idOf("SELECT location_id AS id FROM location_country_profiles WHERE iso2 = 'AE'");
    const saudi = await idOf("SELECT location_id AS id FROM location_country_profiles WHERE iso2 = 'SA'");
    const jordan = await idOf("SELECT location_id AS id FROM location_country_profiles WHERE iso2 = 'JO'");
    expect(location.countryId).toBe(uae);
    expect(location.stateId).toBe(await idOf("SELECT location_id AS id FROM location_state_profiles WHERE iso3166_2 = 'AE-DU'"));
    expect(location.cityId).toBe(await idOf("SELECT id FROM locations WHERE level = 'city' AND name = 'Dubai' AND state_id = ? ORDER BY listing_count DESC LIMIT 1", [location.stateId]));
    expect(location.nearbyIds).toContain(saudi);
    expect(location.nearbyIds).not.toContain(uae);
    expect(location.regionIds).toContain(jordan);
    // Nearby countries are not repeated as region.
    expect(location.regionIds).not.toContain(saudi);
  });

  it("drops a city that is not in the visitor's state, and anything it cannot match", async () => {
    const wrongState = await resolveVisitorLocation({ country: "AE", region: "AZ", city: "Dubai" });
    expect(wrongState.stateId).toBeTruthy();
    expect(wrongState.cityId).toBeNull();

    const unknownCity = await resolveVisitorLocation({ country: "AE", city: "Nowhere-at-all" });
    expect(unknownCity.countryId).toBeTruthy();
    expect(unknownCity.cityId).toBeNull();

    // England holds no cities of its own (London sits under Westminster), so London is found country-wide.
    const london = await resolveVisitorLocation({ country: "GB", region: "ENG", city: "London" });
    expect(london.cityId).toBe(await idOf("SELECT id FROM locations WHERE level = 'city' AND name = 'London' AND country_id = ? ORDER BY listing_count DESC, population DESC, id LIMIT 1", [london.countryId]));

    // The edge's "New York" is the catalogue's "New York City".
    const newYork = await resolveVisitorLocation({ country: "US", region: "NY", city: "New York" });
    expect(newYork.cityId).toBe(await idOf("SELECT id FROM locations WHERE level = 'city' AND name = 'New York City' AND state_id = ? LIMIT 1", [newYork.stateId]));

    // "Frankfurt" in Hesse is the catalogue's "Frankfurt am Main", not Brandenburg's "Frankfurt (Oder)".
    const frankfurt = await resolveVisitorLocation({ country: "DE", region: "HE", city: "Frankfurt" });
    expect(frankfurt.cityId).toBe(await idOf("SELECT id FROM locations WHERE level = 'city' AND name = 'Frankfurt am Main' LIMIT 1"));
    // Without a state, a partial name is not guessed.
    expect((await resolveVisitorLocation({ country: "DE", city: "Frankfurt" })).cityId).toBeNull();

    expect(await resolveVisitorLocation({ country: "ZZ", city: "Dubai" })).toMatchObject({ countryId: null, cityId: null, nearbyIds: [] });
    expect(await resolveVisitorLocation({})).toMatchObject({ countryId: null, stateId: null, cityId: null });
  });
});

describe("GET /v1/public/home heroListings", () => {
  async function heroes(query) {
    const response = await api.get("/v1/public/home", query);
    expect(response.status).toBe(200);
    return response.body.data.heroListings;
  }

  it("ranks each category nearest first, at most 3, all with a photo", async () => {
    const rows = await heroes({ country: "AE", region: "DU", city: "Dubai" });
    const byType = new Map();
    for (const row of rows) byType.set(row.listingType, [...(byType.get(row.listingType) ?? []), row]);
    for (const list of byType.values()) {
      expect(list.length).toBeLessThanOrEqual(3);
      const ranks = list.map((row) => LEVELS.indexOf(row.heroLevel));
      expect(ranks.every((rank) => rank >= 0)).toBe(true);
      expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
      // Featured first: a category is either all featured or (with none anywhere) all not.
      expect(new Set(list.map((row) => row.featured)).size).toBe(1);
    }
    for (const row of rows) {
      expect(row.coverImage).toBeTruthy();
      if (row.heroLevel === "city") expect(row.city).toBe("dubai");
      if (["city", "state", "country"].includes(row.heroLevel)) expect(row.country).toBe("united-arab-emirates");
      if (row.heroLevel === "country") expect(row.state).not.toBe("dubai");
    }
  });

  it("ranks everything as anywhere when the visitor's location is unknown", async () => {
    const rows = await heroes({});
    expect(rows.every((row) => row.heroLevel === "anywhere")).toBe(true);
    expect(await heroes({ country: "ZZ" })).toEqual(rows);
  });

  it("refuses a malformed location", async () => {
    const response = await api.get("/v1/public/home", { country: "UAE" });
    expect(response.status).toBe(422);
  });
});
