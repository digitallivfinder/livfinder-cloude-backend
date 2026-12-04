import { describe, expect, it } from "vitest";
import { assetSignal, buildAssetVocabulary, ownWords, pickModel, understandAssetQuery } from "../../src/modules/search/smartQuery/assets.js";
import { comparable } from "../../src/modules/search/smartQuery/text.js";

/** Catalogues as the API serves them (/filter-options, all=true, 2026-12-03), shortened. */
const brand = (key, slug, label) => ({ id: `${key}:${slug}`, slug, label, value: `${key}:${slug}`, type: key });
const option = (value, label) => ({ value, slug: value, label });
const sellers = (company, individual) => [option("company", company), option("individual", individual)];

const CATALOGUES = {
  yachts: {
    brands: [brand("builder", "benetti", "Benetti"), brand("builder", "lurssen", "Lürssen"), brand("builder", "heesen-yachts", "Heesen Yachts"), brand("builder", "sunseeker", "Sunseeker"), brand("builder", "azimut", "Azimut")],
    sellers: sellers("Broker", "Private owner"),
  },
  jets: {
    brands: [brand("manufacturer", "gulfstream", "Gulfstream"), brand("manufacturer", "bombardier", "Bombardier"), brand("manufacturer", "dassault-falcon", "Dassault Falcon"), brand("manufacturer", "airbus-corporate-jets", "Airbus Corporate Jets")],
    sellers: sellers("Broker", "Private owner"),
  },
  helicopters: {
    brands: [brand("manufacturer", "airbus-helicopters", "Airbus Helicopters"), brand("manufacturer", "bell", "Bell"), brand("manufacturer", "robinson-helicopter", "Robinson Helicopter")],
    sellers: sellers("Broker", "Private owner"),
  },
  watches: {
    brands: [brand("brand", "rolex", "Rolex"), brand("brand", "patek-philippe", "Patek Philippe"), brand("brand", "audemars-piguet", "Audemars Piguet"), brand("brand", "omega", "Omega")],
    sellers: sellers("Dealer", "Private seller"),
    options: {
      condition: [option("unworn", "Unworn"), option("pre_owned", "Pre-owned")],
      isFullSet: [option("true", "Full set")],
      gender: [option("mens", "Men's"), option("ladies", "Women's"), option("unisex", "Unisex")],
      caseMaterial: [option("steel", "Steel"), option("yellow_gold", "Yellow gold"), option("rose_gold", "Rose gold"), option("white_gold", "White gold"), option("titanium", "Titanium")],
      movement: [option("automatic", "Automatic"), option("manual", "Manual"), option("quartz", "Quartz")],
    },
  },
};
const vocabularies = Object.fromEntries(Object.entries(CATALOGUES).map(([category, catalogue]) => [category, buildAssetVocabulary(category, catalogue)]));

const model = (key, parent, slug, label) => ({ id: `model:${parent.slug}:${slug}`, slug, label, value: `model:${parent.slug}:${slug}`, type: "model", parent, listingCount: 1 });
const MODELS = {
  yachts: [model("yachtModel", CATALOGUES.yachts.brands[0], "oasis-34m", "Oasis 34M"), model("yachtModel", CATALOGUES.yachts.brands[3], "manhattan-68", "Manhattan 68")],
  jets: [model("aircraftModel", CATALOGUES.jets.brands[0], "g650er", "G650ER"), model("aircraftModel", CATALOGUES.jets.brands[1], "global-7500", "Global 7500"), model("aircraftModel", CATALOGUES.jets.brands[2], "falcon-7x", "Falcon 7X")],
  helicopters: [model("helicopterModel", CATALOGUES.helicopters.brands[0], "ach145", "ACH145"), model("helicopterModel", CATALOGUES.helicopters.brands[1], "bell-429", "Bell 429")],
  watches: [model("watchModel", CATALOGUES.watches.brands[0], "daytona", "Daytona"), model("watchModel", CATALOGUES.watches.brands[0], "submariner-date", "Submariner Date"), model("watchModel", CATALOGUES.watches.brands[1], "nautilus", "Nautilus")],
};
/** Stands in for findAssetModels: all of a known brand's models, else names starting with the first word. */
const findModelsFor = (category) => async (phrase, { brand: under } = {}) =>
  MODELS[category].filter((item) => (under ? item.parent.slug === under.slug : comparable(item.label).startsWith(phrase.split(" ")[0])));
const PLACES = [
  { id: "city:1", type: "city", label: "Dubai", slug: "dubai", listingCount: 5 },
  { id: "country:2", type: "country", label: "Monaco", slug: "monaco", listingCount: 1 },
];
const findLocations = async (phrase) => PLACES.filter((place) => comparable(place.label).startsWith(phrase));

const read = (category, text) =>
  understandAssetQuery(text, { vocabulary: vocabularies[category], findLocations, findModels: findModelsFor(category) });

describe("smart search reader: yachts, jets, helicopters, watches", () => {
  const cases = [
    // [category, text, expected understood (partial), place id, keyword]
    ["yachts", "benetti oasis 34m monaco", { brand: { slug: "benetti" }, model: { slug: "oasis-34m" } }, "country:2", null],
    ["yachts", "sailing yacht over 30 meters", { type: { value: "sailing_yacht" }, lengthMin: 98, priceMax: null }, null, null],
    ["yachts", "superyacht 40m yacht", { type: { value: "superyacht" }, lengthMin: 131 }, null, null],
    ["yachts", "motor yacht under 40m", { type: { value: "motor_yacht" }, priceMax: 40_000_000, lengthMax: null }, null, null],
    ["yachts", "catamaran 80-100 ft 4 cabins", { type: { value: "catamaran" }, lengthMin: 80, lengthMax: 100, cabinsMin: 4 }, null, null],
    ["yachts", "lurssen from a broker", { brand: { slug: "lurssen" }, listedBy: ["company"] }, null, null],
    ["yachts", "heesen 2020", { brand: { slug: "heesen-yachts" }, yearMin: 2020, yearMax: 2020 }, null, null],
    ["yachts", "sunseeker manhattan dubai under 5m", { model: { slug: "manhattan-68" }, priceMax: 5_000_000 }, "city:1", null],
    ["jets", "gulfstream g650 for 12 passengers", { brand: { slug: "gulfstream" }, model: { slug: "g650er" }, passengersMin: 12 }, null, null],
    ["jets", "midsize jet 8 pax range over 3000 nm", { type: { value: "midsize" }, passengersMin: 8, rangeMin: 3000 }, null, null],
    ["jets", "global 7500 under 2000 hours", { brand: { slug: "bombardier" }, model: { slug: "global-7500" }, flightHoursMax: 2000, priceMax: null }, null, null],
    ["jets", "falcon 7x", { brand: { slug: "dassault-falcon" }, model: { slug: "falcon-7x" } }, null, null],
    ["jets", "ultra long range private jet", { type: { value: "ultra_long_range" } }, null, null],
    ["jets", "airbus jet", { brand: { slug: "airbus-corporate-jets" } }, null, null],
    ["helicopters", "airbus ach145 dubai", { brand: { slug: "airbus-helicopters" }, model: { slug: "ach145" } }, "city:1", null],
    ["helicopters", "light helicopter 4 seats", { type: { value: "light" }, passengersMin: 4 }, null, null],
    ["helicopters", "robinson under 500 hrs", { brand: { slug: "robinson-helicopter" }, flightHoursMax: 500 }, null, null],
    ["helicopters", "bell 429", { brand: { slug: "bell" }, model: { slug: "bell-429" } }, null, null],
    ["watches", "rolex daytona full set", { brand: { slug: "rolex" }, model: { slug: "daytona" }, isFullSet: "true" }, null, null],
    ["watches", "patek nautilus rose gold", { brand: { slug: "patek-philippe" }, model: { slug: "nautilus" }, caseMaterial: "rose_gold" }, null, null],
    ["watches", "ap ladies automatic", { brand: { slug: "audemars-piguet" }, gender: "ladies", movement: "automatic" }, null, null],
    ["watches", "unworn submariner date box and papers", { condition: "unworn", model: { slug: "submariner-date" }, isFullSet: "true" }, null, null],
    ["watches", "used omega mens steel under 10k", { condition: "pre_owned", gender: "mens", caseMaterial: "steel", priceMax: 10_000 }, null, null],
    ["watches", "new rolex", { condition: "unworn" }, null, null],
    ["watches", "rolex gold 2021", { caseMaterial: "yellow_gold", yearMin: 2021 }, null, null],
    ["watches", "zzqx watch", { brand: null }, null, "zzqx"],
    // Nicknames (2026-12-04).
    ["watches", "audemar piguet", { brand: { slug: "audemars-piguet" } }, null, null],
    ["watches", "ss rolex", { brand: { slug: "rolex" }, caseMaterial: "steel" }, null, null],
    ["helicopters", "eurocopter", { brand: { slug: "airbus-helicopters" } }, null, null],
    ["yachts", "yacht for sale", { brand: null }, null, null],
  ];

  it.each(cases)("%s: %s", async (category, text, understood, placeId, keyword) => {
    const result = await read(category, text);
    expect(result.understood).toMatchObject(understood);
    expect(result.understood.location?.id ?? null).toBe(placeId);
    expect(result.understood.keyword).toBe(keyword);
  });
});

describe("smart search reader: which marketplace a sentence is about", () => {
  it("knows its brands, telling types and nouns", () => {
    expect(assetSignal("benetti 40m", vocabularies.yachts)).toEqual({ label: "Benetti", score: 2 });
    expect(assetSignal("superyacht in monaco", vocabularies.yachts)).toEqual({ label: "Superyacht", score: 2 });
    expect(assetSignal("private jet to london", vocabularies.jets)).toEqual({ label: "Private jets", score: 1 });
    expect(assetSignal("rolex", vocabularies.watches)).toEqual({ label: "Rolex", score: 2 });
    expect(assetSignal("airbus helicopter", vocabularies.helicopters)).toEqual({ label: "Airbus Helicopters", score: 3 });
    expect(assetSignal("airbus helicopter", vocabularies.jets)).toEqual({ label: "Airbus Corporate Jets", score: 2 });
    expect(assetSignal("3 bed villa", vocabularies.watches)).toBeNull();
  });

  it("tells whether the marketplace's own words were understood", async () => {
    expect(ownWords((await read("watches", "rolex")).understood)).toBe(true);
    expect(ownWords((await read("watches", "dubai under 10k")).understood)).toBe(false);
  });

  it("names the understood row in order", async () => {
    const { chips } = await read("jets", "gulfstream g650 2018-2022 for 12 passengers under 50m");
    expect(chips.map((chip) => chip.label)).toEqual(["Gulfstream G650ER", "2018–2022", "From 12 passengers", "Up to 50M"]);
  });
});

describe("smart search reader: model picks (2026-12-03 test matrix)", () => {
  it("prefers the model the words name exactly over one a typo reaches, whatever the listings", async () => {
    const leonardo = brand("manufacturer", "leonardo-helicopters", "Leonardo Helicopters");
    const vocabulary = buildAssetVocabulary("helicopters", { brands: [leonardo], sellers: sellers("Broker", "Private owner") });
    const models = [
      { ...model("helicopterModel", leonardo, "aw109-grandnew", "AW109 GrandNew"), listingCount: 5 },
      { ...model("helicopterModel", leonardo, "aw139", "AW139"), listingCount: 0 },
    ];
    const result = await understandAssetQuery("leonardo aw139", { vocabulary, findLocations, findModels: async () => models });
    expect(result.understood.model.slug).toBe("aw139");
  });
});

describe("smart search reader: one model or none", () => {
  const rolex = brand("brand", "rolex", "Rolex");
  const sub = { label: "Submariner", slug: "submariner" };
  const subDate = { label: "Submariner Date", slug: "submariner-date" };
  it("names a model only when the words fit just one", () => {
    expect(pickModel("911", [{ label: "911 Turbo S" }, { label: "911 GT3 RS" }])).toBeNull();
    expect(pickModel("submariner", [subDate, sub], rolex)).toBe(sub);
    expect(pickModel("submariner", [subDate], rolex)).toBe(subDate);
    expect(pickModel("day", [{ label: "Daytona" }, { label: "Day-Date 40" }], rolex)).toBeNull();
    expect(pickModel("aw139", [{ label: "AW109 GrandNew" }, { label: "AW139" }])).toEqual({ label: "AW139" });
  });
});
