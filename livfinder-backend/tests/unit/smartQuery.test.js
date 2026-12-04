import { describe, expect, it, vi } from "vitest";
import { buildVocabulary } from "../../src/modules/search/smartQuery/vocabulary.js";
import { parseQuery } from "../../src/modules/search/smartQuery/parseQuery.js";
import { understandQuery } from "../../src/modules/search/smartQuery/understandQuery.js";
import { comparable } from "../../src/modules/search/smartQuery/text.js";

/** The real-estate catalogue as the API serves it (filter-options, 2026-12-03), minus the dev DB's "Test" type. */
const TYPES = [
  ["apartments", "Apartment", "residential"],
  ["villas", "Villa", "both"],
  ["townhouses", "Townhouse", "residential"],
  ["penthouses", "Penthouse", "residential"],
  ["compounds", "Compound", "residential"],
  ["duplexes", "Duplex", "residential"],
  ["full-floors", "Full Floor", "both"],
  ["half-floors", "Half Floor", "both"],
  ["buildings", "Whole Building", "both"],
  ["land", "Land", "both"],
  ["bungalows", "Bungalow", "residential"],
  ["hotel-apartments", "Hotel Apartment", "both"],
  ["office-spaces", "Office Space", "commercial"],
  ["retail", "Retail", "commercial"],
  ["warehouses", "Warehouse", "commercial"],
  ["shops", "Shop", "commercial"],
  ["show-rooms", "Show Room", "commercial"],
  ["farms", "Farm", "commercial"],
].map(([value, label, segment]) => ({ value, label, segment }));

const vocabulary = buildVocabulary({
  propertyTypes: TYPES,
  completionStatuses: [{ value: "ready", label: "Ready" }, { value: "off_plan", label: "Off Plan" }],
  markets: [{ value: "resale", label: "Resale" }, { value: "new_launch", label: "New Launch" }],
  rentPeriods: [{ value: "yearly", label: "Yearly" }, { value: "monthly", label: "Monthly" }],
  segments: [{ value: "residential", label: "Residential" }],
  amenities: [
    { value: "balcony", label: "Balcony" }, { value: "shared-pool", label: "Shared Pool" }, { value: "shared-gym", label: "Shared Gym" },
    { value: "pets-allowed", label: "Pets Allowed" }, { value: "central-a-c", label: "Central A/C" }, { value: "concierge-service", label: "Concierge Service" },
  ],
  furnishings: [{ value: "furnished", label: "Furnished" }, { value: "unfurnished", label: "Unfurnished" }, { value: "semi_furnished", label: "Semi Furnished" }],
  developers: [
    { value: "emaar-properties", label: "Emaar Properties" }, { value: "emaar-misr", label: "Emaar Misr" },
    { value: "damac-properties", label: "DAMAC Properties" }, { value: "dubai-properties", label: "Dubai Properties" },
    { value: "sobha-realty", label: "Sobha Realty" }, { value: "majid-al-futtaim", label: "Majid Al Futtaim" },
  ],
});

const uae = { country: { slug: "united-arab-emirates" } };
const PLACES = [
  { id: "city:1", type: "city", label: "Dubai", slug: "dubai", listingCount: 5, ancestors: uae },
  { id: "state:2", type: "state", label: "Dubai", slug: "dubai", listingCount: 5, ancestors: uae },
  { id: "community:3", type: "community", label: "Dubai Marina", slug: "dubai-marina", listingCount: 1, ancestors: uae },
  { id: "community:4", type: "community", label: "Palm Jumeirah", slug: "palm-jumeirah", listingCount: 3, ancestors: uae },
  { id: "community:5", type: "community", label: "Jumeirah Village Circle", slug: "jumeirah-village-circle", listingCount: 2, ancestors: uae },
  { id: "community:6", type: "community", label: "Downtown Dubai", slug: "downtown-dubai", listingCount: 4, ancestors: uae },
  { id: "community:7", type: "community", label: "Dubai Hills Estate", slug: "dubai-hills-estate", listingCount: 2, ancestors: uae },
  { id: "community:8", type: "community", label: "Business Bay", slug: "business-bay", listingCount: 6, ancestors: uae },
  { id: "community:9", type: "community", label: "Sands", slug: "sands", listingCount: 1, ancestors: uae },
  { id: "country:10", type: "country", label: "United Arab Emirates", slug: "united-arab-emirates", listingCount: 20 },
  { id: "city:11", type: "city", label: "London", slug: "london", listingCount: 4, ancestors: { country: { slug: "united-kingdom" } } },
  { id: "city:12", type: "city", label: "London", slug: "london-ontario", listingCount: 4, ancestors: { country: { slug: "canada" } } },
  { id: "country:13", type: "country", label: "Monaco", slug: "monaco", listingCount: 2 },
  { id: "city:14", type: "city", label: "Pool", slug: "pool", listingCount: 0, ancestors: { country: { slug: "united-kingdom" } } },
  { id: "state:15", type: "state", label: "Tirol", slug: "tirol", listingCount: 0, ancestors: { country: { slug: "austria" } } },
  { id: "state:16", type: "state", label: "Ajman", slug: "ajman", listingCount: 0, ancestors: uae },
  { id: "community:17", type: "community", label: "Emaar Beachfront", slug: "emaar-beachfront", listingCount: 2, ancestors: uae },
  { id: "community:18", type: "community", label: "DAMAC Hills", slug: "damac-hills", listingCount: 1, ancestors: uae },
];

/** Stands in for the MySQL adapter: names that start with, then contain, the phrase; most listings first. */
const findLocations = vi.fn(async (phrase) => {
  const name = (place) => comparable(place.label);
  const prefix = PLACES.filter((place) => name(place).startsWith(phrase));
  const contains = PLACES.filter((place) => !prefix.includes(place) && name(place).includes(phrase));
  return [...prefix, ...contains].sort((a, b) => b.listingCount - a.listingCount);
});

const read = (text, options = {}) => understandQuery(text, { vocabulary, findLocations, markets: new Set(["united-arab-emirates"]), ...options });
const place = (result) => result.understood.location?.id ?? null;

describe("smart search reader: understood filters", () => {
  const cases = [
    // [text, expected understood (partial), expected place id, expected keyword]
    ["3 bed villa for rent in dubai marina under 5m", { purpose: "rent", propertyType: { value: "villas" }, bedrooms: ["3"], priceMax: 5_000_000, rentPeriod: "yearly" }, "community:3", null],
    ["apartment dubai", { propertyType: { value: "apartments" }, propertySegment: "residential" }, "city:1", null],
    ["flat in jvc", { propertyType: { value: "apartments" } }, "community:5", null],
    ["studio for rent jlt monthly", { purpose: "rent", bedrooms: ["0"], rentPeriod: "monthly" }, null, "jlt"],
    ["2-3 beds townhouse dubai hills", { bedrooms: ["2", "3"], propertyType: { value: "townhouses" } }, "community:7", null],
    ["3+ bedroom penthouse", { bedrooms: ["3", "4", "5", "6", "7", "8+"], propertyType: { value: "penthouses" } }, null, null],
    ["8 bed mansion", { bedrooms: ["8+"], propertyType: { value: "villas" } }, null, null],
    ["3 beds 2 baths apartment", { bedrooms: ["3"], bathrooms: ["2"], propertyType: { value: "apartments" } }, null, null],
    ["4 bedroom villa 3-4 bathrooms", { bedrooms: ["4"], bathrooms: ["3", "4"], propertyType: { value: "villas" } }, null, null],
    ["2+ baths townhouse", { bedrooms: [], bathrooms: ["2", "3", "4", "5", "6", "7", "8+"], propertyType: { value: "townhouses" } }, null, null],
    ["three bedroom apartment", { bedrooms: ["3"] }, null, null],
    ["2 br apartment", { bedrooms: ["2"] }, null, null],
    ["2br apartment", { bedrooms: ["2"] }, null, null],
    ["2bhk apartment", { bedrooms: ["2"] }, null, null],
    ["2 bed or 3 bed apartment", { bedrooms: ["2", "3"] }, null, null],
    ["studio or 1 bed", { bedrooms: ["0", "1"] }, null, null],
    ["villa under 2,500,000 aed", { priceMax: 2_500_000, priceCurrency: "AED" }, null, null],
    ["villa between 2 and 3 million", { priceMin: 2_000_000, priceMax: 3_000_000 }, null, null],
    ["apartment 1.5m-2m", { priceMin: 1_500_000, priceMax: 2_000_000 }, null, null],
    ["apartment 1.5–2m", { priceMin: 1_500_000, priceMax: 2_000_000 }, null, null],
    ["office from 500k", { propertyType: { value: "office-spaces" }, propertySegment: "commercial", priceMin: 500_000 }, null, null],
    ["$5m villa", { priceMax: 5_000_000, priceCurrency: "USD" }, null, null],
    ["villa 5000000", { priceMax: 5_000_000 }, null, null],
    ["villa max 3m", { priceMax: 3_000_000 }, null, null],
    ["apartment below 900k", { priceMax: 900_000 }, null, null],
    ["villa 2025", { priceMax: null }, null, "2025"],
    ["2000 sqft apartment", { priceMax: null, areaMin: 2000, areaMax: null, propertyType: { value: "apartments" } }, null, null],
    ["under 5", { priceMax: null }, null, "under 5"],
    ["off plan apartment dubai", { completionStatus: "off_plan", purpose: null }, "city:1", null],
    ["off-plan villa for rent", { purpose: "rent", completionStatus: null }, null, null],
    ["new launch dubai", { market: "new_launch" }, "city:1", null],
    ["resale villa", { market: "resale", purpose: null }, null, null],
    ["ready to move apartment", { completionStatus: "ready" }, null, null],
    ["commercial villa", { propertySegment: "commercial", propertyType: { value: "villas" } }, null, null],
    ["commercial apartment", { propertySegment: "residential", propertyType: { value: "apartments" } }, null, null],
    ["shop for rent business bay", { purpose: "rent", propertyType: { value: "shops" }, propertySegment: "commercial" }, "community:8", null],
    ["vila dubai", { propertyType: { value: "villas" } }, "city:1", null],
    ["appartment in palm", { propertyType: { value: "apartments" } }, "community:4", null],
    ["townhose", { propertyType: { value: "townhouses" } }, null, null],
    ["apartment in sands", { propertyType: { value: "apartments" } }, "community:9", null],
    ["sands", { propertyType: null }, "community:9", null],
    ["villa with sea view in dubai", { propertyType: { value: "villas" } }, "city:1", "sea view"],
    ["villa or apartment dubai", { propertyType: { value: "villas" } }, "city:1", "apartment"],
    ["uae villa", { propertyType: { value: "villas" } }, "country:10", null],
    ["Villa In DUBAI MARINA", { propertyType: { value: "villas" } }, "community:3", null],
    ["dubai 3 bed marina", { bedrooms: ["3"] }, "city:1", "marina"],
    ["villa per month dubai", { purpose: "rent", rentPeriod: "monthly" }, "city:1", null],
    ["for sale apartment", { purpose: "sale" }, null, null],
    ["apartment to let", { purpose: "rent" }, null, null],
    ["lease office", { purpose: "rent", propertyType: { value: "office-spaces" } }, null, null],
    ["hotel apartment", { propertyType: { value: "hotel-apartments" } }, null, null],
    ["serviced apartment", { propertyType: { value: "hotel-apartments" } }, null, null],
    ["full floor office", { propertyType: { value: "full-floors" } }, null, "office"],
    ["plot in dubai", { propertyType: { value: "land" } }, "city:1", null],
    ["warehouse", { propertyType: { value: "warehouses" }, propertySegment: "commercial" }, null, null],
    ["jvc 1 bedroom under 1.2m ready", { bedrooms: ["1"], priceMax: 1_200_000, completionStatus: "ready" }, "community:5", null],
    ["downtown penthouse", { propertyType: { value: "penthouses" } }, "community:6", null],
    ["monaco", {}, "country:13", null],
    ["asdfgh", { propertyType: null }, null, "asdfgh"],
    // Real searches from 2026-12-03 that the reader missed at first.
    ["want to buy 2 deb apart in dubai", { purpose: "sale", bedrooms: ["2"], propertyType: { value: "apartments" } }, "city:1", null],
    ["3 bed rooms in palm jumeirah", { bedrooms: ["3"] }, "community:4", null],
    ["rnt a flat in dubai", { purpose: "rent", propertyType: { value: "apartments" } }, "city:1", null],
    // A place with nothing listed yet, in a country the site sells in, is still a place.
    ["rnt a flat in ajman", { purpose: "rent" }, "state:16", null],
    ["villa rentel dubai", { purpose: "rent" }, "city:1", null],
    ["purchse apartment", { purpose: "sale" }, null, null],
    ["2 bedroom appt dubai marina", { bedrooms: ["2"], propertyType: { value: "apartments" } }, "community:3", null],
    ["villa with pool", { propertyType: { value: "villas" }, amenities: ["shared-pool"] }, null, null],
    ["apartment with balcony and gym dubai", { amenities: ["balcony", "shared-gym"] }, "city:1", null],
    ["office with balcony", { propertyType: { value: "office-spaces" }, amenities: [] }, null, null],
    ["palm jumeirah villa with shared pool", { amenities: ["shared-pool"] }, "community:4", null],
    // Quick wins, 2026-12-04: sizes, furnishing, local bedroom formats, more words.
    ["villa 5000 sq ft", { propertyType: { value: "villas" }, areaMin: 5000 }, null, null],
    ["100 sqm apartment", { areaMin: 1076 }, null, null],
    ["over 3000 sqft", { areaMin: 3000, areaMax: null }, null, null],
    ["under 1500 sqft", { areaMin: null, areaMax: 1500 }, null, null],
    ["1000-2000 sqft", { areaMin: 1000, areaMax: 2000 }, null, null],
    ["plot 10000 sqft", { propertyType: { value: "land" }, areaMin: null }, null, null],
    ["furnished apartment", { furnishing: "furnished" }, null, null],
    ["semi furnished villa", { furnishing: "semi_furnished" }, null, null],
    ["unfurnished flat", { furnishing: "unfurnished" }, null, null],
    ["2.5 baths", { bathrooms: ["2"] }, null, null],
    ["3bd 2ba", { bedrooms: ["3"], bathrooms: ["2"] }, null, null],
    ["3bedvilla", { bedrooms: ["3"], propertyType: { value: "villas" } }, null, null],
    ["t3 apartment", { bedrooms: ["3"] }, null, null],
    ["3+1 apartment", { bedrooms: ["3"] }, null, null],
    ["4 pièces", { bedrooms: ["3"] }, null, null],
    ["terraced house", { propertyType: { value: "townhouses" } }, null, null],
    ["store for rent", { propertyType: { value: "shops" } }, null, null],
    ["pet friendly apartment with central ac", { amenities: ["pets-allowed", "central-a-c"] }, null, null],
    ["new build villa", { market: "new_launch" }, null, null],
    ["under 5 crore", { priceMax: 50_000_000 }, null, null],
    ["$5,000/month", { priceMax: 5000, rentPeriod: "monthly", purpose: "rent" }, null, null],
    ["I am looking for a family villa", { propertyType: { value: "villas" } }, null, null],
    ["nice villa in dubai", { propertyType: { value: "villas" } }, "city:1", null],
    // Developers (2026-12-04): New Launch + developer, after places.
    ["emaar", { developer: { value: "emaar-properties" }, market: "new_launch" }, null, null],
    ["villa by damac", { developer: { value: "damac-properties" }, market: "new_launch", propertyType: { value: "villas" } }, null, null],
    ["3 bed apartment sobha dubai", { developer: { value: "sobha-realty" }, bedrooms: ["3"] }, "city:1", null],
    ["emaar misr", { developer: { value: "emaar-misr" } }, null, null],
    ["emaar properties", { developer: { value: "emaar-properties" } }, null, null],
    ["maf", { developer: { value: "majid-al-futtaim" } }, null, null],
    ["emaar beachfront", { developer: null, market: null }, "community:17", null],
    ["damac hills villa", { developer: null }, "community:18", null],
    // "Properties in Dubai" is what this means, not the developer Dubai Properties.
    ["dubai properties", { developer: null }, "city:1", null],
    ["villa dubai", { developer: null }, "city:1", null],
    ["emaar for rent", { developer: null, market: null }, null, "emaar"],
    ["resale emaar", { developer: null, market: "resale" }, null, "emaar"],
    ["sobha realty", { developer: { value: "sobha-realty" } }, null, null],
    ["sobha realty for rent", { developer: null }, null, "sobha realty"],
    ["chalet tirol", { propertyType: { value: "villas" } }, null, "tirol"],
    ["فيلا في دبي", { propertyType: null }, null, "فيلا في دبي"],
  ];

  it.each(cases)("%s", async (text, understood, placeId, keyword) => {
    const result = await read(text);
    expect(result.understood).toMatchObject(understood);
    expect(place(result)).toBe(placeId);
    expect(result.understood.keyword).toBe(keyword);
  });
});

describe("smart search reader: rules", () => {
  it("lets typed words beat the Buy | Rent toggle", async () => {
    expect((await read("buy villa", { purpose: "rent" })).understood).toMatchObject({ purpose: "sale", rentPeriod: null });
    expect((await read("villa dubai", { purpose: "rent" })).understood).toMatchObject({ purpose: "rent", rentPeriod: "yearly" });
  });

  it("offers the other places with the same name", async () => {
    const result = await read("dubai");
    expect(place(result)).toBe("city:1");
    expect(result.alternatives.location.map((entity) => entity.id)).toContain("state:2");
  });

  it("prefers the visitor's country between equal places", async () => {
    expect(place(await read("london apartment", { country: "united-kingdom" }))).toBe("city:11");
    expect(place(await read("london apartment", { country: "canada" }))).toBe("city:12");
  });

  it("returns nothing understood for empty or punctuation-only text", async () => {
    for (const text of ["", "   ", "!!!", null, undefined]) {
      const result = await read(text);
      expect(result.chips).toEqual([]);
      expect(result.understood).toMatchObject({ purpose: null, propertyType: null, location: null, keyword: null, priceMax: null, bedrooms: [] });
    }
  });

  it("caps the text at 120 characters and the place lookups at 12", async () => {
    findLocations.mockClear();
    const result = await read("qwerty ".repeat(40));
    expect(result.query.length).toBeLessThanOrEqual(120);
    expect(findLocations.mock.calls.length).toBeLessThanOrEqual(12);
  });

  it("accepts a place the index matched despite typos", async () => {
    const typoFinder = async (phrase) => (phrase === "dubay marena" ? [{ ...PLACES[2], exact: true }] : []);
    const result = await understandQuery("villa dubay marena", { vocabulary, findLocations: typoFinder });
    expect(place(result)).toBe("community:3");
    expect(result.understood.keyword).toBe(null);
  });

  it("prefers a place spelled as typed over a corrected one", async () => {
    const finder = async () => [{ id: "city:20", type: "city", label: "Palma", slug: "palma", listingCount: 9, exact: true }, PLACES[12]];
    expect(place(await understandQuery("monaco", { vocabulary, findLocations: finder }))).toBe("country:13");
  });

  it("works without a place finder (index down): every leftover word is text search", async () => {
    const result = await understandQuery("villa dubai marina", { vocabulary });
    expect(result.understood).toMatchObject({ propertyType: { value: "villas" }, location: null, keyword: "dubai marina" });
  });

  it("never understands a value the catalogue does not offer", () => {
    const bare = buildVocabulary({ propertyTypes: [{ value: "villas", label: "Villa", segment: "both" }] });
    expect(parseQuery("apartment off plan new launch monthly", bare)).toMatchObject({ propertyType: null, completionStatus: null, market: null, rentPeriod: null });
  });
});

describe("smart search reader: the understood row", () => {
  it("names every filter in order", async () => {
    const { chips } = await read("3 bed villa for rent in dubai marina under 5m");
    expect(chips.map((chip) => chip.label)).toEqual(["Rent", "Yearly", "Villa", "3 beds", "Dubai Marina", "Up to 5M"]);
  });

  it("writes beds, prices and text the way the pills do", async () => {
    const labels = async (text) => (await read(text)).chips.map((chip) => chip.label);
    expect(await labels("studio or 1 bed")).toEqual(["Studio, 1 bed"]);
    expect(await labels("3+ beds")).toEqual(["3+ beds"]);
    expect(await labels("villa between 2 and 3 million usd")).toEqual(["Villa", "USD 2M – USD 3M"]);
    expect(await labels("from 750k")).toEqual(["From 750K"]);
    expect(await labels("sea view")).toEqual(["“sea view”"]);
  });
});

describe("smart search reader: regressions from the 2026-12-03 test matrix", () => {
  it("reads a number joined to a word by a hyphen", () => {
    expect(parseQuery("3-bed villa, dubai.", vocabulary).bedrooms).toEqual(["3"]);
    expect(parseQuery("4-bedroom townhouse", vocabulary).bedrooms).toEqual(["4"]);
    expect(parseQuery("2-3 bed apartment", vocabulary).bedrooms).toEqual(["2", "3"]);
  });

  it("keeps a known word for something nothing is listed under as search words, never a place", () => {
    const yearlyOnly = buildVocabulary({ propertyTypes: TYPES, rentPeriods: [{ value: "yearly", label: "Yearly" }] });
    const parsed = parseQuery("apartment for rent monthly", yearlyOnly);
    expect(parsed.rentPeriod).toBeNull();
    expect(parsed.keywordParts).toEqual(["monthly"]);
    expect(parsed.segments.flat()).not.toContain("monthly");
    expect(parseQuery("off plan villa", yearlyOnly).keywordParts).toEqual(["off plan"]);
    // Offered, it is a filter as before.
    expect(parseQuery("apartment for rent monthly", vocabulary)).toMatchObject({ rentPeriod: "monthly", keywordParts: [] });
  });
});
