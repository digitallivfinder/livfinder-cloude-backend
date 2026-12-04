import { afterAll, describe, expect, it } from "vitest";
import { client, execute, queryOne } from "../helpers/testApp.js";
import { closePool } from "../../src/db/pool.js";

/**
 * The smart search box's API (docs/plans/2026-12-03-smart-search.md, phase 3), against the real
 * database and, when MEILI_URL is set, the real index (MySQL answers otherwise). The reader's
 * rules are covered sentence by sentence in tests/unit/smartQuery.test.js; this checks the route,
 * the log and the text search the box hands its leftover words to.
 */
const api = client();
const loggedIds = [];

afterAll(async () => {
  // Tests share the database people browse: the log rows they write do not stay.
  for (const id of loggedIds) await execute("DELETE FROM search_queries WHERE id = ?", [id]);
  await closePool();
});

const suggest = (params) => api.get("/v1/public/search/suggest", params);

describe("GET /v1/public/search/suggest", () => {
  it("reads a sentence into filters, the understood row and suggestions", async () => {
    const response = await suggest({ q: "3 bed villa for rent in dubai marina under 5m" });
    expect(response.status).toBe(200);
    const data = response.body.data;
    expect(data.understood).toMatchObject({
      purpose: "rent",
      propertyType: { value: "villas" },
      bedrooms: ["3"],
      priceMax: 5_000_000,
      rentPeriod: "yearly",
      location: { slug: "dubai-marina", type: "community" },
      keyword: null,
    });
    expect(data.chips.map((chip) => chip.key)).toEqual(["purpose", "rentPeriod", "propertyType", "bedrooms", "location", "price"]);
    expect(data.groups.find((group) => group.key === "locations").items[0].entity.slug).toBe("dubai-marina");
    expect(["meilisearch", "mysql"]).toContain(data.source);
  });

  it("lets typed words beat the toggle and keeps unknown words as text search", async () => {
    const data = (await suggest({ q: "buy apartment with zzqx", purpose: "rent" })).body.data;
    expect(data.understood).toMatchObject({ purpose: "sale", propertyType: { value: "apartments" }, keyword: "zzqx" });
  });

  it("offers popular places for an empty box", async () => {
    const data = (await suggest({ q: "", country: "united-arab-emirates" })).body.data;
    expect(data.understood).toBeNull();
    for (const group of data.groups) expect(group.key).toBe("popular");
  });

  it("never fails on odd text, and refuses only bad parameters (422)", async () => {
    for (const q of ["!!!", "فيلا في دبي", "x".repeat(500), "'; DROP TABLE listings; --"]) {
      expect((await suggest({ q })).status).toBe(200);
    }
    expect((await suggest({ q: "x".repeat(501) })).status).toBe(422);
    expect((await suggest({ q: "villa", purpose: "lease" })).status).toBe(422);
    expect((await suggest({ q: "villa", country: "UAE!" })).status).toBe(422);
  });

  it("shows companies and agents by public fields only", async () => {
    const data = (await suggest({ q: "realty" })).body.data;
    for (const group of data.groups.filter((item) => ["companies", "agents"].includes(item.key))) {
      for (const item of group.items) {
        expect(item).not.toHaveProperty("email");
        expect(item).not.toHaveProperty("phone");
      }
    }
  });
});

describe("GET /v1/public/search/suggest?category=cars", () => {
  it("reads a cars sentence: make, model, years, mileage, condition, price", async () => {
    const response = await suggest({ q: "used porsche 911 turbo 2020-2023 under 20k km under 300k", category: "cars" });
    expect(response.status).toBe(200);
    expect(response.body.data.understood).toMatchObject({
      make: { slug: "porsche" },
      model: { slug: "911-turbo-s" },
      condition: "used",
      yearMin: 2020,
      yearMax: 2023,
      mileageMax: 20_000,
      priceMax: 300_000,
    });
  });

  it("offers makes before places for a few letters", async () => {
    const data = (await suggest({ q: "lam", category: "cars" })).body.data;
    expect(data.groups[0]).toMatchObject({ key: "models", items: [{ type: "brand", entity: { slug: "lamborghini" } }] });
  });

  it("reads every marketplace, and refuses an unknown one", async () => {
    const understood = async (q, category) => (await suggest({ q, category })).body.data.understood;
    expect(await understood("benetti 40m yacht", "yachts")).toMatchObject({ brand: { slug: "benetti" }, lengthMin: 131 });
    expect(await understood("midsize jet 8 passengers", "jets")).toMatchObject({ type: { value: "midsize" }, passengersMin: 8 });
    expect(await understood("light helicopter", "helicopters")).toMatchObject({ type: { value: "light" } });
    expect(await understood("rolex daytona full set", "watches")).toMatchObject({ brand: { slug: "rolex" }, model: { slug: "daytona" }, isFullSet: "true" });
    expect((await suggest({ q: "x", category: "boats" })).status).toBe(422);
  });
});

describe("another marketplace's words (owner, 2026-12-03)", () => {
  const elsewhere = async (q, category) => (await suggest({ q, category })).body.data.elsewhere;

  it("asks about Cars when a car make is typed on Real Estate", async () => {
    expect(await elsewhere("farafi under 300 to 500", "real-estate")).toEqual([{ category: "cars", label: "Ferrari" }]);
    expect(await elsewhere("land rover defender", "real-estate")).toEqual([{ category: "cars", label: "Land Rover" }]);
  });

  it("asks about Real Estate when a property is typed on Cars", async () => {
    expect(await elsewhere("3 bed villa dubai", "cars")).toEqual([{ category: "real-estate", label: "Villa" }]);
  });

  it("knows every marketplace", async () => {
    expect(await elsewhere("rolex daytona", "real-estate")).toEqual([{ category: "watches", label: "Rolex" }]);
    expect(await elsewhere("superyacht monaco", "real-estate")).toEqual([{ category: "yachts", label: "Superyacht" }]);
    expect(await elsewhere("private jet to london", "cars")).toEqual([{ category: "jets", label: "Private jets" }]);
    expect(await elsewhere("airbus helicopter", "watches")).toEqual([{ category: "helicopters", label: "Airbus Helicopters" }]);
  });

  it("stays quiet when the sentence fits where it was typed", async () => {
    expect(await elsewhere("3 bed villa dubai", "real-estate")).toEqual([]);
    expect(await elsewhere("lamborghini villa", "real-estate")).toEqual([]);
    expect(await elsewhere("ferrari", "cars")).toEqual([]);
  });
});

describe("POST /v1/public/search/log", () => {
  it("writes one anonymous row, read again on the server", async () => {
    const response = await api.send("post", "/v1/public/search/log", { q: "villa in dubai marina with zzqx", source: "homepage", resultCount: 3 });
    expect(response.status).toBe(204);
    const row = await queryOne(
      `SELECT id, query_normalized, user_id, visitor_id, result_count, filters FROM search_queries
        WHERE JSON_UNQUOTE(JSON_EXTRACT(filters, '$.via')) = 'smart-search' ORDER BY id DESC LIMIT 1`
    );
    loggedIds.push(row.id);
    const filters = typeof row.filters === "string" ? JSON.parse(row.filters) : row.filters;
    expect(row).toMatchObject({ query_normalized: "villa in dubai marina with zzqx", user_id: null, visitor_id: null, result_count: 3 });
    expect(filters).toMatchObject({ source: "homepage", unmatched: "zzqx", understood: { propertyType: "villas" } });
  });

  it("refuses a log without text or with an unknown source", async () => {
    expect((await api.send("post", "/v1/public/search/log", { q: "", source: "homepage" })).status).toBe(422);
    expect((await api.send("post", "/v1/public/search/log", { q: "villa", source: "elsewhere" })).status).toBe(422);
  });
});

describe("text search on listings (the box's leftover words)", () => {
  it("matches words in any order, and still finds what the whole phrase found", async () => {
    const listings = (await api.get("/v1/public/listings", { category: "real-estate", pageSize: 50 })).body.data;
    const sample = listings.find((listing) => String(listing.title).trim().split(/\s+/).length >= 3);
    if (!sample) return;
    const [first, second, third] = String(sample.title).trim().split(/\s+/);
    const ids = async (keyword) => (await api.get("/v1/public/listings", { keyword, pageSize: 50 })).body.data.map((listing) => listing.id);
    const phrase = await ids(`${first} ${second} ${third}`);
    const reversed = await ids(`${third} ${second} ${first}`);
    expect(phrase).toContain(sample.id);
    expect(reversed).toContain(sample.id);
  });
});
