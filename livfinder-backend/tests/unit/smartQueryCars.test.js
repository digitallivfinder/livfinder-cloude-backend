import { describe, expect, it, vi } from "vitest";
import { buildCarVocabulary, modelMatches, understandCarQuery } from "../../src/modules/search/smartQuery/cars.js";
import { comparable } from "../../src/modules/search/smartQuery/text.js";

/** The Cars catalogue as the API serves it (filter-options with all=true, 2026-12-03), shortened. */
const make = (slug, label) => ({ id: `make:${slug}`, slug, label, value: `make:${slug}`, type: "make" });
const MAKES = [
  make("porsche", "Porsche"), make("ferrari", "Ferrari"), make("lamborghini", "Lamborghini"), make("rolls-royce", "Rolls-Royce"),
  make("mercedes-benz", "Mercedes-Benz"), make("mercedes-amg", "Mercedes-AMG"), make("land-rover", "Land Rover"), make("range-rover", "Range Rover"),
  make("bmw", "BMW"), make("bentley", "Bentley"),
];
const BODY_TYPES = [
  ["supercars", "Supercar"], ["luxury-suvs", "Luxury SUV"], ["coupes", "Coupé"], ["convertibles", "Convertible"], ["classic-cars", "Classic Car"],
].map(([value, label]) => ({ value, slug: value, label }));
const vocabulary = buildCarVocabulary({
  makes: MAKES,
  bodyTypes: BODY_TYPES,
  conditions: [{ value: "new", label: "New" }, { value: "used", label: "Used" }, { value: "certified_pre_owned", label: "Certified pre-owned" }],
  sellers: [{ value: "company", label: "Dealer" }, { value: "individual", label: "Private seller" }],
  options: {
    exteriorColor: ["black", "white", "red", "green", "grey"].map((value) => ({ value, label: value })),
    interiorColor: ["black", "tan", "red"].map((value) => ({ value, label: value })),
    fuelType: [{ value: "petrol", label: "Petrol" }],
    transmission: [{ value: "dual_clutch", label: "Dual clutch" }, { value: "manual", label: "Manual" }],
  },
});

const model = (makeSlug, slug, label, listingCount = 1) => ({ id: `model:${makeSlug}:${slug}`, slug, label, value: `model:${makeSlug}:${slug}`, type: "model", parent: make(makeSlug, MAKES.find((m) => m.slug === makeSlug).label), listingCount });
const MODELS = [
  model("porsche", "911-turbo-s", "911 Turbo S", 3), model("porsche", "911-gt3-rs", "911 GT3 RS", 1), model("porsche", "cayenne", "Cayenne"),
  model("ferrari", "sf90", "SF90 Stradale"), model("rolls-royce", "cullinan", "Cullinan"), model("range-rover", "sport", "Sport"),
  model("mercedes-benz", "g-class", "G-Class"),
];
/** Stands in for /filter-options/cars/carModel: names starting with the first word, under the make when given. */
const findModels = vi.fn(async (phrase, { make: under } = {}) =>
  MODELS.filter((item) => (!under || item.parent.slug === under.slug) && comparable(item.label).startsWith(phrase.split(" ")[0]))
);
const PLACES = [
  { id: "city:1", type: "city", label: "Dubai", slug: "dubai", listingCount: 5 },
  { id: "city:2", type: "city", label: "New York", slug: "new-york", listingCount: 2 },
  { id: "country:3", type: "country", label: "Monaco", slug: "monaco", listingCount: 1 },
];
const findLocations = async (phrase) => PLACES.filter((place) => comparable(place.label).startsWith(phrase));

const read = (text) => understandCarQuery(text, { vocabulary, findLocations, findModels });

describe("smart search reader, cars: understood filters", () => {
  const cases = [
    ["porsche 911 turbo dubai under 300k", { make: { slug: "porsche" }, model: { slug: "911-turbo-s" }, priceMax: 300_000 }, "city:1", null],
    // Two 911s in the catalogue: the make is kept and "911" searches both (2026-12-03 test pass).
    ["porsche 911", { make: { slug: "porsche" }, model: null }, null, "911"],
    ["cullinan monaco", { make: { slug: "rolls-royce" }, model: { slug: "cullinan" } }, "country:3", null],
    ["merc suv", { make: { slug: "mercedes-benz" }, bodyType: { value: "luxury-suvs" } }, null, null],
    ["amg coupe", { make: { slug: "mercedes-amg" }, bodyType: { value: "coupes" } }, null, null],
    ["range rover sport", { make: { slug: "range-rover" }, model: { slug: "sport" } }, null, null],
    ["porshe cayenne", { make: { slug: "porsche" }, model: { slug: "cayenne" } }, null, null],
    ["lambo 2020-2023", { make: { slug: "lamborghini" }, yearMin: 2020, yearMax: 2023, priceMin: null, priceMax: null }, null, null],
    ["ferrari from 2019", { yearMin: 2019, yearMax: null }, null, null],
    ["ferrari after 2019", { yearMin: 2020 }, null, null],
    ["classic car before 1990", { bodyType: { value: "classic-cars" }, yearMax: 1989 }, null, null],
    ["bentley 2022", { yearMin: 2022, yearMax: 2022 }, null, null],
    ["bmw 2021+", { yearMin: 2021, yearMax: null }, null, null],
    ["supercar under 20k km", { bodyType: { value: "supercars" }, mileageMax: 20_000, priceMax: null }, null, null],
    ["porsche less than 10,000 miles", { mileageMax: 16_093 }, null, null],
    ["porsche over 5000 km", { mileageMin: 5000 }, null, null],
    ["new porsche", { condition: "new" }, null, null],
    ["used ferrari from a dealer", { condition: "used", listedBy: ["company"] }, null, null],
    // Colours, fuel and gearbox; nicknames (2026-12-04).
    ["red ferrari with tan interior", { make: { slug: "ferrari" }, exteriorColor: "red", interiorColor: "tan" }, null, null],
    ["red interior", { interiorColor: "red", exteriorColor: null }, null, null],
    ["grey porsche pdk", { exteriorColor: "grey", transmission: "dual_clutch" }, null, null],
    ["manual 911", { transmission: "manual" }, null, "911"],
    ["diesel bmw", { make: { slug: "bmw" }, fuelType: null }, null, "diesel"],
    ["g wagon", { model: { slug: "g-class" } }, null, null],
    ["black g63", { model: { slug: "g-class" }, exteriorColor: "black" }, null, null],
    ["gt3 rs", { model: { slug: "911-gt3-rs" } }, null, null],
    ["911 turbo s", { model: { slug: "911-turbo-s" } }, null, null],
    ["10k-30k km", { mileageMin: 10_000, mileageMax: 30_000, priceMin: null }, null, null],
    ["rs6", { priceMax: null, priceCurrency: null }, null, "rs6 avant"],
    ["ferrari for sale gcc spec", { make: { slug: "ferrari" } }, null, null],
    ["certified pre owned bmw private seller", { condition: "certified_pre_owned", listedBy: ["individual"] }, null, null],
    ["ferrari new york", { condition: null }, "city:2", null],
    ["ferrari 250k - 400k", { priceMin: 250_000, priceMax: 400_000 }, null, null],
    // Since 2026-12-04 the interior colour is a filter.
    ["ferrari with red interior", { make: { slug: "ferrari" }, interiorColor: "red", exteriorColor: null }, null, null],
    ["zzqx", { make: null, model: null }, null, "zzqx"],
    // Makes take two typos from 6 letters; "farafi" is a known misspelling (2026-12-03).
    ["farari", { make: { slug: "ferrari" } }, null, null],
    ["farafi", { make: { slug: "ferrari" } }, null, null],
    ["lamborgni", { make: { slug: "lamborghini" } }, null, null],
  ];

  it.each(cases)("%s", async (text, understood, placeId, keyword) => {
    const result = await read(text);
    expect(result.understood).toMatchObject(understood);
    expect(result.understood.location?.id ?? null).toBe(placeId);
    expect(result.understood.keyword).toBe(keyword);
  });
});

describe("smart search reader, cars: rules", () => {
  it("reads nothing from empty or odd text", async () => {
    for (const text of ["", "!!!", null]) {
      const { understood, chips } = await read(text);
      expect(chips).toEqual([]);
      expect(understood).toMatchObject({ make: null, model: null, keyword: null, yearMin: null, priceMax: null });
    }
  });

  it("does not read a lone number as a model without a make", async () => {
    expect((await read("911")).understood.model).toBeNull();
  });

  it("names the understood row in order", async () => {
    const { chips } = await read("used porsche 911 turbo 2020-2023 under 20k km dubai under 300k");
    expect(chips.map((chip) => chip.label)).toEqual(["Used", "Porsche 911 Turbo S", "2020–2023", "Up to 20K km", "Dubai", "Up to 300K"]);
  });

  it("matches models by the start of each word", () => {
    expect(modelMatches("911 turbo", "911 Turbo S")).toBe(true);
    expect(modelMatches("911 gt", "911 GT3 RS")).toBe(true);
    expect(modelMatches("911 turbo s rs", "911 Turbo S")).toBe(false);
    expect(modelMatches("cayene", "Cayenne")).toBe(true);
  });
});
