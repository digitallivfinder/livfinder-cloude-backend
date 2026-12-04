import { B, E, phrasePattern, take, takeNamed, takePhrases, takePrices } from "./parseQuery.js";
import { STOP_WORDS } from "./rules.js";
import { comparable, compactAmount, editDistance, normalizeText, segmentsOf, typoAllowance } from "./text.js";
import { numberForms, phraseIndex } from "./vocabulary.js";
import { findPlace, priceLabel } from "./understandQuery.js";
import { CAR_CONDITION_OPTIONS, SELLER_TYPE_COPY_BY_CATEGORY, YACHT_TYPE_OPTIONS, aircraftSizeOptions } from "../marketAndSeller.js";

/**
 * The smart search reader for the asset marketplaces — cars, yachts, jets, helicopters, watches
 * (docs/plans/2026-12-03-smart-search.md, phase 6). One reader; each marketplace is a config in
 * ASSET_CONFIGS: its brand and model lists, its type toggle, its measures (mileage, length,
 * cabins, passengers, range, flight hours) and its own options (watches' gender, case, movement,
 * box & papers). Every value comes from the API's option lists or the backend's own constants.
 *
 * The result's `brand`, `model` and `type` are the same for every marketplace; cars also carries
 * them as `make` and `bodyType`, the names its filters use.
 */

const YEAR = "(?:19|20)\\d{2}";
const MAX_MODEL_LOOKUPS = 12;
const KM_PER_MILE = 1.60934;
const FT_PER_METRE = 3.28084;
const latestYear = () => new Date().getFullYear() + 1;
const isYear = (value) => value >= 1900 && value <= latestYear();

/**
 * Brands are a short, closed list of distinctive names, so they take one more typo than ordinary
 * words from 6 letters ("farari", "lamborgni"); still only names starting with the typed letter.
 */
const brandTypos = (word) => (word.length >= 6 ? 2 : typoAllowance(word));

/** Words a brand name ends in that people leave out ("Airbus Helicopters" → "airbus"). */
const BRAND_SUFFIXES = ["yachts", "yacht", "yachting", "helicopters", "helicopter", "aircraft", "corporate jets", "business jets", "jets", "watches", "original"];

const COMMON = {
  year: true,
  // Words around a search that no filter holds, in every asset marketplace ("for sale", "low mileage").
  fillers: ["sale", "buy", "purchase", "low", "mileage", "model", "year"],
  seller: {
    company: ["from a dealer", "dealership", "dealers", "dealer", "showroom", "brokerage", "brokers", "broker"],
    individual: ["private seller", "private owner", "private sale", "by owner", "from owner", "owner", "private"],
  },
};

/** "new" is a condition, except in a place name ("new york"). */
const NEW_PLACE_WORDS = ["york", "jersey", "zealand", "delhi", "south wales", "mexico", "orleans", "hampshire", "caledonia", "england", "brunswick", "cairo"];

export const ASSET_CONFIGS = {
  cars: {
    brandKey: "make",
    modelKey: "carModel",
    brandSynonyms: {
      // Misspellings further from the name than typo matching reaches, seen in real searches.
      ferrari: ["farafi", "ferary", "farary"],
      "mercedes-benz": ["mercedes", "merc", "benz", "mercedes benz"],
      "mercedes-amg": ["amg", "merc amg", "mercedes amg"],
      mclaren: ["mc laren"],
      jaguar: ["jag", "jags"],
      "rolls-royce": ["rolls", "rolls royce"],
      lamborghini: ["lambo"],
      volkswagen: ["vw"],
      "land-rover": ["landrover", "land rover"],
      "range-rover": ["rangerover", "range rover"],
      "aston-martin": ["aston", "aston martin"],
      chevrolet: ["chevy"],
      "alfa-romeo": ["alfa", "alfa romeo"],
      bmw: ["beemer"],
    },
    // Body types from the catalogue (the cars' "propertyType"), with what people type instead.
    type: {
      source: "catalogue",
      key: "propertyType",
      synonyms: {
        "luxury-suvs": ["suv", "4x4"],
        "luxury-sedans": ["sedan", "saloon"],
        coupes: ["coupe"],
        convertibles: ["cabriolet", "cabrio", "roadster", "drop top", "droptop"],
        "classic-cars": ["classic", "vintage"],
        electric: ["ev", "electric car"],
        "grand-tourers": ["gt", "grand tourer"],
        "off-road": ["offroad", "off road"],
        supercars: ["sports car", "sport car"],
      },
      // Only these say "car" on their own; "electric" or "classic" could be anything.
      telling: ["supercars", "hypercars"],
    },
    condition: {
      options: CAR_CONDITION_OPTIONS,
      phrases: {
        certified_pre_owned: ["certified pre owned", "certified preowned", "certified", "cpo"],
        used: ["pre owned", "preowned", "second hand", "secondhand", "used"],
      },
      newValue: "new",
    },
    measures: ["mileage"],
    // Nicknames and short forms, read as the catalogue's own words before anything else.
    rewrites: {
      "g wagon": "g class", gwagon: "g class", "g wagen": "g class", gwagen: "g class", g63: "g class", "g 63": "g class", g500: "g class",
      "gt3 rs": "911 gt3 rs", "gt3rs": "911 gt3 rs", "turbo s": "911 turbo s", rs6: "rs6 avant", "zero km": "0 km", "zero kms": "0 km",
      "s680": "maybach s680", "sf 90": "sf90", "dbx 707": "dbx707",
    },
    fillers: ["gcc", "spec", "specs", "km", "kms", "miles"],
    // The cars' own options, each matched against its option list from the API. Interior first,
    // so "tan interior" is never read as the outside colour.
    options: {
      interiorColor: {
        black: ["black interior", "black leather"], tan: ["tan interior", "tan leather", "cognac interior"], brown: ["brown interior", "brown leather"],
        red: ["red interior", "red leather"], beige: ["beige interior", "cream interior", "beige leather"], grey: ["grey interior", "gray interior"],
      },
      exteriorColor: {
        black: ["matte black", "black"], white: ["pearl white", "white"], silver: ["silver"], grey: ["nardo grey", "grey", "gray"], blue: ["blue"],
        red: ["rosso corsa", "rosso", "red"], green: ["british racing green", "green"], yellow: ["giallo", "yellow"], gold: ["gold"],
      },
      fuelType: {
        petrol: ["petrol", "gasoline"], diesel: ["diesel"], plug_in_hybrid: ["plug in hybrid", "phev"], hybrid: ["hybrid"], hydrogen: ["hydrogen"],
      },
      transmission: {
        automatic: ["automatic", "auto"], manual: ["manual", "stick shift", "stick"], dual_clutch: ["dual clutch", "dct", "pdk"],
        semi_automatic: ["semi automatic"], cvt: ["cvt"],
      },
    },
    nouns: ["car", "cars", "supercar", "supercars", "hypercar", "vehicle", "automobile"],
  },
  yachts: {
    brandKey: "builder",
    modelKey: "yachtModel",
    brandSynonyms: {
      lurssen: ["lurssen", "luerssen"], "perini-navi": ["perini"], sanlorenzo: ["san lorenzo"], "gulf-craft": ["gulfcraft"], "nautor-swan": ["swan"],
      "damen-yachting": ["damen"],
    },
    type: {
      source: "fixed",
      options: YACHT_TYPE_OPTIONS,
      phrases: {
        superyacht: ["super yacht", "superyachts", "superyacht", "mega yacht", "megayacht", "megayachts"],
        sailing_yacht: ["sailing yacht", "sailing yachts", "sail boat", "sailboat", "sailing"],
        catamaran: ["catamarans", "catamaran"],
        motor_yacht: ["motor yacht", "motor yachts", "motoryacht", "motor boat", "motorboat", "power boat", "speedboat", "speed boat", "motor"],
      },
      telling: ["superyacht", "sailing_yacht", "catamaran", "motor_yacht"],
    },
    measures: ["length", "cabins"],
    fillers: ["power"],
    nouns: ["yacht", "yachts", "boat", "boats", "vessel"],
  },
  jets: {
    brandKey: "manufacturer",
    modelKey: "aircraftModel",
    brandSynonyms: { "dassault-falcon": ["dassault", "falcon"] },
    // "citation" names Cessna's models, so the brand is said for it and the word stays for the model.
    rewrites: { citation: "cessna citation", hondajet: "honda aircraft hondajet", "honda jet": "honda aircraft hondajet", pc24: "pc-24", pc12: "pc-12", "falcon 2000": "falcon 2000lxs", g650: "g650er", "phenom 300": "phenom 300e" },
    type: {
      source: "fixed",
      options: aircraftSizeOptions("jets"),
      phrases: {
        ultra_long_range: ["ultra long range", "ultra long range jet", "ulr", "long range"],
        midsize: ["super midsize", "super mid size", "midsize jet", "mid size jet", "mid size", "midsize"],
        heavy: ["heavy jet", "large jet", "heavy"],
        light: ["very light jet", "very light", "light jet", "light"],
      },
      telling: [],
    },
    measures: ["passengers", "range", "flightHours"],
    fillers: ["range", "capacity", "seating", "flight", "with"],
    nouns: ["private jet", "private jets", "business jet", "jet", "jets", "plane", "planes", "aircraft", "airplane"],
  },
  helicopters: {
    brandKey: "manufacturer",
    modelKey: "helicopterModel",
    brandSynonyms: {
      "airbus-helicopters": ["eurocopter", "airbus"], "leonardo-helicopters": ["agustawestland", "agusta westland", "agusta", "augusta", "leonardo"],
      sikorsky: ["sikorski"], "robinson-helicopter": ["robinson"],
    },
    rewrites: { h130: "ach130", ec130: "ach130", h145: "ach145", ec145: "ach145", h160: "ach160", s76: "s-76d", "s 76": "s-76d", "s-76": "s-76d" },
    type: {
      source: "fixed",
      options: aircraftSizeOptions("helicopters"),
      phrases: { light: ["light"], medium: ["medium", "intermediate"], heavy: ["heavy"] },
      telling: [],
    },
    measures: ["passengers", "range", "flightHours"],
    fillers: ["range", "capacity", "seating", "flight"],
    nouns: ["helicopter", "helicopters", "chopper", "choppers", "heli", "helo"],
  },
  watches: {
    brandKey: "brand",
    modelKey: "watchModel",
    brandSynonyms: {
      "patek-philippe": ["patek", "patek phillipe", "patek philipe"],
      "jaeger-lecoultre": ["jaeger", "jlc", "jaeger lecoultre"],
      "a-lange-sohne": ["lange", "a lange", "lange sohne", "a lange sohne"],
      "iwc-schaffhausen": ["iwc"],
      "audemars-piguet": ["audemars", "ap", "audemar piguet", "audemars piquet"],
      "vacheron-constantin": ["vacheron", "vc"],
      "fp-journe": ["journe", "fp journe", "f p journe"],
      "mb-and-f": ["mb f", "mbf", "mb and f", "mb & f"],
      "tag-heuer": ["tag", "tag heuer", "tagheuer"],
      "glashutte-original": ["glashutte", "glashütte", "glashutte original"],
      "h-moser-cie": ["moser", "h moser", "moser cie", "moser and cie"],
      "parmigiani-fleurier": ["parmigiani"],
      bvlgari: ["bulgari"],
    },
    rewrites: {
      yachtmaster: "yacht master", "yacht master": "yacht master", portuguese: "portugieser", rm011: "rm 011", rm035: "rm 035",
      pepsi: "gmt master ii", batman: "gmt master ii", "gmt master": "gmt master ii", president: "day date", moonwatch: "speedmaster",
      sub: "submariner", daydate: "day date", skydweller: "sky dweller", "mb f": "mbf",
    },
    condition: {
      optionKey: "condition",
      phrases: {
        unworn: ["never worn", "unworn"],
        pre_owned: ["pre owned", "preowned", "second hand", "secondhand", "used", "worn"],
      },
      // "new" / "brand new", guarded against place names like cars' New.
      newValue: "unworn",
    },
    // Watches' own choices, each matched against its option list from the API.
    options: {
      isFullSet: { "true": ["full set", "box and papers", "box & papers", "box papers", "with papers", "with box"] },
      gender: { mens: ["mens", "men", "gents", "for him"], ladies: ["ladies", "lady", "womens", "women", "for her"], unisex: ["unisex"] },
      caseMaterial: {
        rose_gold: ["rose gold", "pink gold", "red gold", "everose"],
        white_gold: ["white gold"],
        yellow_gold: ["yellow gold", "gold"],
        steel: ["stainless steel", "steel", "ss"],
        platinum: ["platinum"],
        titanium: ["titanium"],
        ceramic: ["ceramic"],
        carbon: ["carbon fibre", "carbon fiber", "carbon"],
      },
      movement: {
        spring_drive: ["spring drive"],
        automatic: ["automatic", "self winding", "self wind"],
        manual: ["hand wound", "manual wind", "manual"],
        quartz: ["quartz"],
        solar: ["solar"],
      },
    },
    measures: [],
    nouns: ["watch", "watches", "timepiece", "timepieces", "wristwatch"],
  },
};

const NUMBER = "(?<n>\\d+(?:[.,]\\d+)*)\\s*(?<k>k|thousand)?";
const MORE = "(?:over|above|more\\s+than|min|minimum|from|at\\s+least)";
const LESS = "(?:under|below|less\\s+than|max|maximum|up\\s*to|within)";

/**
 * Each measure: its unit, how a typed value converts to the filter's unit, and what a bare value
 * means (a minimum, a maximum, or exactly that). Read before prices, so "under 20k km" or "under
 * 2000 hours" never reads as money.
 */
const MEASURES = {
  mileage: { unit: "(?<unit>kms?|kilomet(?:er|re)s?|miles?|mi)", convert: (v, unit) => (/^mi/.test(unit) ? v * KM_PER_MILE : v), bare: "max", label: (v) => `${compactAmount(v)} km` },
  // Metres need their word, or a yacht noun after them: "40m" alone is forty million.
  length: {
    unit: "(?<unit>ft|feet|foot|metres?|meters?|m(?=\\s*(?:long|yachts?|boats?|motor|sailing|super)))",
    convert: (v, unit) => (/^(m|met)/.test(unit) ? v * FT_PER_METRE : v),
    bare: "min",
    label: (v) => `${Math.round(v)} ft`,
  },
  cabins: { unit: "(?<unit>cabins?|staterooms?|berths?)", bare: "min", label: (v) => `${v} cabins` },
  passengers: { unit: "(?<unit>passengers?|pax|seats?|seaters?|people|persons?|guests?)", bare: "min", label: (v) => `${v} passengers` },
  range: { unit: "(?<unit>nm|nautical\\s+miles?)", bare: "min", label: (v) => `${compactAmount(v)} nm` },
  flightHours: { unit: "(?<unit>flight\\s+hours?|hours|hrs|fh)", bare: "max", label: (v) => `${compactAmount(v)} hours` },
};

const measurePatterns = (unit) => ({
  max: new RegExp(`${B}${LESS}\\s*${NUMBER}\\s*${unit}${E}`, "gu"),
  min: new RegExp(`${B}${MORE}\\s*${NUMBER}\\s*${unit}${E}`, "gu"),
  plus: new RegExp(`${B}${NUMBER}\\s*\\+\\s*${unit}${E}`, "gu"),
  range: new RegExp(`${B}(?<a>\\d+(?:[.,]\\d+)*)\\s*(?<ak>k)?\\s*(?:-|to)\\s*${NUMBER}\\s*${unit}${E}`, "gu"),
  bare: new RegExp(`${B}${NUMBER}\\s*${unit}${E}`, "gu"),
});
const MEASURE_PATTERNS = Object.fromEntries(Object.entries(MEASURES).map(([key, measure]) => [key, measurePatterns(measure.unit)]));

const YEAR_PATTERNS = {
  range: new RegExp(`${B}(?:between\\s+)?(?<a>${YEAR})\\s*(?:-|to|and)\\s*(?<b>${YEAR})${E}`, "gu"),
  from: new RegExp(`${B}(?:(?<w>from|since|newer\\s+than|after)\\s+(?<a>${YEAR})|(?<b>${YEAR})\\s*(?:\\+|or\\s+newer|and\\s+newer|onwards))${E}`, "gu"),
  to: new RegExp(`${B}(?<w>before|older\\s+than|up\\s*to|until)\\s+(?<a>${YEAR})${E}`, "gu"),
  exact: new RegExp(`${B}(?<a>${YEAR})${E}`, "gu"),
};
const NEW_PATTERN = new RegExp(`${B}(?:brand\\s+new|new)${E}(?!\\s+(?:${NEW_PLACE_WORDS.map(phrasePattern).join("|")})${E})`, "gu");

/**
 * Replaces the nickname `from` with the catalogue's words `to`, unless the words around it already
 * say so: "turbo s" after "911", or "gmt master" before "ii".
 */
function rewrite(text, from, to) {
  return text.replace(new RegExp(`${B}${phrasePattern(from)}${E}`, "gu"), (match, offset, whole) => {
    const at = to.indexOf(from);
    const before = at > 0 ? to.slice(0, at).trim() : "";
    const after = at >= 0 ? to.slice(at + from.length).trim() : "";
    if (before && whole.slice(0, offset).trimEnd().endsWith(before)) return match;
    if (after && whole.slice(offset + match.length).trimStart().startsWith(after)) return match;
    return to;
  });
}

const numberOf = (groups, key = "n") => {
  const base = Number(String(groups[key]).replace(/,/g, ""));
  return Number.isFinite(base) ? base * (key === "n" && groups.k ? 1000 : 1) : null;
};

/** Phrase index for options ({ value, label, slug }) plus synonyms by slug, singular and plural. */
function namedPhrases(options, synonyms = {}) {
  const phrases = new Map();
  const add = (phrase, value) => {
    for (const form of numberForms(comparable(phrase))) if (!phrases.has(form)) phrases.set(form, value);
  };
  for (const option of options) {
    add(option.label, option.value);
    if (option.slug) add(option.slug, option.value);
    // "Airbus Helicopters" → "airbus", "Heesen Yachts" → "heesen".
    const label = comparable(option.label);
    const suffix = BRAND_SUFFIXES.find((word) => label.endsWith(` ${word}`));
    if (suffix) add(label.slice(0, -suffix.length - 1), option.value);
  }
  for (const [slug, words] of Object.entries(synonyms)) {
    const option = options.find((item) => (item.slug || item.value) === slug);
    if (option) words.forEach((word) => add(word, option.value));
  }
  return [...phrases].map(([phrase, value]) => ({ phrase, value })).sort((a, b) => b.phrase.length - a.phrase.length);
}

/** Phrase table → index of the values offered (option lists from the API), longest first. */
const offeredPhrases = (table, options) => phraseIndex(table, new Set((options || []).map((option) => option.value)));
const labelsOf = (options = []) => new Map(options.map((option) => [option.value, option.label]));

/**
 * What a marketplace's reader may understand. `brands`, `types` (catalogue types, cars) and the
 * `options` lists come from /filter-options; `sellers` from SELLER_TYPE_COPY_BY_CATEGORY. Pure.
 */
export function buildAssetVocabulary(category, { brands = [], types = [], sellers = [], options = {} } = {}) {
  const config = ASSET_CONFIGS[category];
  const typeOptions = config.type ? (config.type.source === "catalogue" ? types : config.type.options) : [];
  const typePhrases = !config.type
    ? []
    : config.type.source === "catalogue"
    ? namedPhrases(typeOptions, config.type.synonyms)
    : offeredPhrases(config.type.phrases, typeOptions);
  const conditionOptions = config.condition ? config.condition.options || options[config.condition.optionKey] || [] : [];
  const ownOptions = Object.fromEntries(
    Object.entries(config.options || {}).map(([key, table]) => [key, { phrases: offeredPhrases(table, options[key]), labels: labelsOf(options[key]) }])
  );
  // Option words nothing is listed under yet ("diesel" with only petrol cars): kept as search
  // words, never looked up as a place ("manual" is also a town).
  const offeredValues = (key) => new Set((options[key] || []).map((option) => option.value));
  const unoffered = Object.entries(config.options || {})
    .flatMap(([key, table]) => Object.entries(table).filter(([value]) => !offeredValues(key).has(value)).flatMap(([, phrases]) => phrases))
    .sort((a, b) => b.length - a.length);
  return {
    category,
    config,
    brands: new Map(brands.map((brand) => [brand.value, brand])),
    brandPhrases: namedPhrases(brands, config.brandSynonyms),
    types: new Map(typeOptions.map((type) => [type.value, type])),
    typePhrases,
    conditions: config.condition ? offeredPhrases(config.condition.phrases, conditionOptions) : [],
    offersNew: Boolean(config.condition?.newValue && conditionOptions.some((item) => item.value === config.condition.newValue)),
    sellers: offeredPhrases(COMMON.seller, sellers),
    nouns: config.nouns.map((noun) => ({ phrase: noun, value: true })).sort((a, b) => b.phrase.length - a.phrase.length),
    options: ownOptions,
    unoffered,
    labels: { condition: labelsOf(conditionOptions), seller: labelsOf(sellers) },
  };
}

/** The filters a sentence states outright for an asset marketplace, and the words left. Pure. */
export function parseAssetQuery(input, vocabulary) {
  const { config } = vocabulary;
  let text = normalizeText(input);
  for (const [from, to] of Object.entries(config.rewrites || {})) text = rewrite(text, from, to);
  const measures = {};
  const year = { min: null, max: null };

  // Measures first: "under 20k km", "over 30m long", "8 passengers" are never prices.
  for (const key of config.measures) {
    const measure = MEASURES[key];
    const patterns = MEASURE_PATTERNS[key];
    const value = { min: null, max: null };
    const convert = (raw, unit) => (raw === null ? null : Math.round(measure.convert ? measure.convert(raw, unit) : raw));
    text = take(text, patterns.range, (groups) => {
      if (value.min !== null || value.max !== null) return false;
      const a = convert(numberOf(groups, "a") * (groups.ak || groups.k ? 1000 : 1), groups.unit);
      const b = convert(numberOf(groups), groups.unit);
      value.min = Math.min(a, b);
      value.max = Math.max(a, b);
    });
    text = take(text, patterns.max, (groups) => {
      if (value.max !== null) return false;
      value.max = convert(numberOf(groups), groups.unit);
    });
    for (const pattern of [patterns.min, patterns.plus]) {
      text = take(text, pattern, (groups) => {
        if (value.min !== null) return false;
        value.min = convert(numberOf(groups), groups.unit);
      });
    }
    text = take(text, patterns.bare, (groups) => {
      if (value.min !== null || value.max !== null) return false;
      value[measure.bare] = convert(numberOf(groups), groups.unit);
    });
    measures[key] = value;
  }

  // Years before prices: "2019-2022" is a range of years, never of money.
  text = take(text, YEAR_PATTERNS.range, (groups) => {
    const a = Number(groups.a);
    const b = Number(groups.b);
    if (year.min !== null || !isYear(a) || !isYear(b)) return false;
    year.min = Math.min(a, b);
    year.max = Math.max(a, b);
  });
  text = take(text, YEAR_PATTERNS.from, (groups) => {
    const value = Number(groups.a ?? groups.b);
    if (year.min !== null || !isYear(value)) return false;
    year.min = /after|newer/.test(groups.w || "") ? value + 1 : value;
  });
  text = take(text, YEAR_PATTERNS.to, (groups) => {
    const value = Number(groups.a);
    if (year.max !== null || !isYear(value)) return false;
    year.max = /before|older/.test(groups.w || "") ? value - 1 : value;
  });
  text = take(text, YEAR_PATTERNS.exact, (groups) => {
    const value = Number(groups.a);
    if (year.min !== null || year.max !== null || !isYear(value)) return false;
    year.min = value;
    year.max = value;
  });

  const prices = takePrices(text);
  text = prices.text;

  const own = {};
  for (const [key, { phrases }] of Object.entries(vocabulary.options)) {
    const found = takePhrases(text, phrases);
    text = found.text;
    own[key] = found.value;
  }
  const keywordParts = [];
  for (const phrase of vocabulary.unoffered || []) {
    text = take(text, new RegExp(`${B}${phrasePattern(phrase)}${E}`, "gu"), (_, match) => {
      keywordParts.push(match.trim());
    });
  }
  const seller = takePhrases(text, vocabulary.sellers);
  const condition = takePhrases(seller.text, vocabulary.conditions);
  text = condition.text;
  let conditionValue = condition.value;
  if (!conditionValue && vocabulary.offersNew) {
    text = take(text, NEW_PATTERN, () => {
      conditionValue = config.condition.newValue;
    });
  }
  const brand = takeNamed(text, vocabulary.brandPhrases, { allowance: brandTypos });
  const type = vocabulary.typePhrases.length
    ? config.type.source === "catalogue"
      ? takeNamed(brand.text, vocabulary.typePhrases)
      : takePhrases(brand.text, vocabulary.typePhrases)
    : { text: brand.text, value: null };
  // The marketplace's own nouns ("yacht", "private jet") say which marketplace, not what to filter.
  const nouns = takePhrases(type.text, vocabulary.nouns);

  const segments = segmentsOf(nouns.text)
    .map((tokens) => tokens.filter((token) => !STOP_WORDS.has(token) && !COMMON.fillers.includes(token) && !(config.fillers || []).includes(token) && /[\p{L}\p{N}]/u.test(token)))
    .filter((tokens) => tokens.length);

  return {
    brand: brand.value,
    type: type.value,
    // Read on the whole sentence: a brand may have used the word ("Airbus Helicopters").
    noun: Boolean(nouns.value || takePhrases(normalizeText(input), vocabulary.nouns).value),
    condition: conditionValue,
    listedBy: seller.value ? [seller.value] : [],
    yearMin: year.min,
    yearMax: year.max,
    measures,
    options: own,
    priceMin: prices.priceMin,
    priceMax: prices.priceMax,
    priceCurrency: prices.priceCurrency,
    keywordParts,
    segments,
  };
}

/**
 * Whether a catalogue model answers the typed words: each typed word is the start of the model's
 * word in that position, a typo allowed in longer words ("911 turbo" → 911 Turbo S).
 */
/**
 * The words of a model's name the typed words are read against. A model named with its brand's
 * word ("Falcon 7X" by Dassault Falcon, "Bell 429") also answers the rest of its name, since the
 * brand already took that word.
 */
function modelWords(typed, label, brandLabel) {
  const brandWords = new Set(brandLabel ? comparable(brandLabel).split(" ") : []);
  const all = comparable(label).split(" ");
  if (!brandWords.size || !brandWords.has(all[0]) || typed.includes(all[0])) return all;
  // "Range Rover SV" by Range Rover answers "sv": every leading word of the brand's name goes.
  let start = 0;
  while (start < all.length - 1 && brandWords.has(all[start])) start += 1;
  return all.slice(start);
}

export function modelMatches(phrase, label, brandLabel = null, { typos = true } = {}) {
  const typed = comparable(phrase).split(" ");
  const words = modelWords(typed, label, brandLabel);
  if (typed.length > words.length) return false;
  // A word with digits is a model number: "h145" is never a typo of "h175".
  return typed.every((word, i) => words[i].startsWith(word) || (typos && word.length >= 4 && !/\d/.test(word) && editDistance(word, words[i]) <= typoAllowance(word)));
}

/**
 * The one model `phrase` names among the models it matches, or null when it fits several: a
 * model named without a typo beats typo matches ("aw139" is AW139, not AW109), and of several
 * only one named in full counts ("submariner" with Submariner Date also listed). "911" with both
 * 911 Turbo S and 911 GT3 RS names neither, so it stays as search words that find both.
 */
export function pickModel(phrase, found, brand = null) {
  if (found.length <= 1) return found[0] || null;
  const exact = found.filter((model) => modelMatches(phrase, model.label, brand?.label, { typos: false }));
  const pool = exact.length ? exact : found;
  if (pool.length === 1) return pool[0];
  const typed = comparable(phrase).split(" ");
  const whole = pool.filter((model) => modelWords(typed, model.label, brand?.label).join(" ") === typed.join(" "));
  return whole.length === 1 ? whole[0] : null;
}

/** The longest run of leftover words naming a model of `brand` (any brand when there is none). */
async function findModel(segments, findModels, brand) {
  let lookups = 0;
  for (let s = 0; s < segments.length; s += 1) {
    const tokens = segments[s];
    for (let start = 0; start < tokens.length; start += 1) {
      for (let size = Math.min(4, tokens.length - start); size >= 1; size -= 1) {
        const phrase = tokens.slice(start, start + size).join(" ");
        // A lone number or short word only counts under a known brand ("911" with Porsche).
        if (!brand && size === 1 && (phrase.length < 3 || /^\d+$/.test(phrase))) continue;
        if (++lookups > MAX_MODEL_LOOKUPS) return { model: null, segments };
        const found = (await findModels(phrase, { brand })).filter((model) => modelMatches(phrase, model.label, brand?.label));
        const model = pickModel(phrase, found, brand);
        if (model) {
          const rest = segments.map((other, index) => (index === s ? [tokens.slice(0, start), tokens.slice(start + size)] : [other])).flat().filter((part) => part.length);
          return { model, segments: rest };
        }
      }
    }
  }
  return { model: null, segments };
}

function yearLabel({ yearMin, yearMax }) {
  if (yearMin !== null && yearMax !== null) return yearMin === yearMax ? String(yearMin) : `${yearMin}–${yearMax}`;
  if (yearMin !== null) return `From ${yearMin}`;
  if (yearMax !== null) return `Up to ${yearMax}`;
  return null;
}

function measureLabel(key, { min, max }) {
  const show = MEASURES[key].label;
  if (min !== null && max !== null) return min === max ? show(min) : `${show(min)} – ${show(max)}`;
  if (max !== null) return `Up to ${show(max)}`;
  if (min !== null) return `From ${show(min)}`;
  return null;
}

/**
 * Reads an asset marketplace's sentence into filters. `findModels(phrase, { brand })` returns
 * catalogue models in the /filter-options entity shape; `findLocations` is the places adapter.
 */
export async function understandAssetQuery(text, { vocabulary, findLocations = null, findModels = null, country = null, markets = null } = {}) {
  const parsed = parseAssetQuery(text, vocabulary);
  let brand = parsed.brand ? vocabulary.brands.get(parsed.brand) : null;
  const modelSearch = findModels ? await findModel(parsed.segments, findModels, brand) : { model: null, segments: parsed.segments };
  const model = modelSearch.model;
  if (model && !brand && model.parent) brand = model.parent;
  const place = findLocations
    ? await findPlace(modelSearch.segments, findLocations, { country, markets })
    : { location: null, alternatives: [], leftovers: modelSearch.segments.flat() };
  const type = parsed.type ? vocabulary.types.get(parsed.type) : null;

  const measures = Object.fromEntries(
    Object.entries(parsed.measures).flatMap(([key, value]) => [[`${key}Min`, value.min], [`${key}Max`, value.max]])
  );
  const understood = {
    brand: brand || null,
    model: model || null,
    type: type ? { value: type.value, label: type.label } : null,
    condition: parsed.condition,
    listedBy: parsed.listedBy,
    yearMin: parsed.yearMin,
    yearMax: parsed.yearMax,
    ...measures,
    ...parsed.options,
    priceMin: parsed.priceMin,
    priceMax: parsed.priceMax,
    priceCurrency: parsed.priceCurrency,
    location: place.location,
    keyword: [...parsed.keywordParts, ...place.leftovers].join(" ").trim() || null,
  };
  // Cars' filters call them make and body type.
  if (vocabulary.category === "cars") Object.assign(understood, { make: understood.brand, bodyType: understood.type });

  const optionLabel = (key) => (understood[key] ? vocabulary.options[key].labels.get(understood[key]) || understood[key] : null);
  const chips = [
    ["condition", understood.condition ? vocabulary.labels.condition.get(understood.condition) || understood.condition : null],
    ["brand", understood.model ? `${understood.brand?.label ? `${understood.brand.label} ` : ""}${understood.model.label}` : understood.brand?.label || null],
    ["type", understood.type?.label || null],
    ...Object.keys(vocabulary.options).map((key) => [key, optionLabel(key)]),
    ["year", yearLabel(understood)],
    ...Object.entries(parsed.measures).map(([key, value]) => [key, measureLabel(key, value)]),
    ["listedBy", understood.listedBy.map((value) => vocabulary.labels.seller.get(value) || value).join(", ") || null],
    ["location", understood.location?.label || null],
    ["price", priceLabel(understood)],
    ["keyword", understood.keyword ? `“${understood.keyword}”` : null],
  ]
    .filter(([, label]) => label)
    .map(([key, label]) => ({ key, label }));

  return {
    query: normalizeText(text),
    remainder: modelSearch.segments.map((tokens) => tokens.join(" ")).join(" "),
    understood,
    chips,
    alternatives: { location: place.alternatives },
  };
}

/** Whether the reader understood words that only make sense in this marketplace. */
export function ownWords(understood) {
  return Boolean(
    understood.brand || understood.model || understood.type || understood.condition ||
      Object.entries(understood).some(([key, value]) => /(Min|Max)$/.test(key) && !/^(year|price)/.test(key) && value !== null) ||
      ["gender", "caseMaterial", "movement", "isFullSet"].some((key) => understood[key])
  );
}

/**
 * A quick test that a sentence is about this marketplace, for "Search … in Yachts?" on another
 * tab: its brand, a telling type ("superyacht") or one of its nouns ("private jet"). `score` says
 * how sure (brand or type 2, noun 1, added up), so "airbus helicopter" is Helicopters rather than
 * the Airbus jets. No lookups.
 */
export function assetSignal(text, vocabulary) {
  const parsed = parseAssetQuery(text, vocabulary);
  const brand = parsed.brand ? vocabulary.brands.get(parsed.brand) : null;
  const telling = parsed.type && vocabulary.config.type?.telling?.includes(parsed.type) ? vocabulary.types.get(parsed.type) : null;
  const score = (brand ? 2 : 0) + (telling ? 2 : 0) + (parsed.noun ? 1 : 0);
  if (!score) return null;
  return { label: brand?.label || telling?.label || NOUN_LABELS[vocabulary.category], score };
}

const NOUN_LABELS = { cars: "Cars", yachts: "Yachts", jets: "Private jets", helicopters: "Helicopters", watches: "Watches" };

const VOCABULARY_TTL_MS = 10 * 60 * 1000;
const cache = new Map();

/** A marketplace's vocabulary from the catalogue, kept for 10 minutes; a failed load is not kept. */
export function loadAssetVocabulary(category) {
  const cached = cache.get(category);
  if (cached && Date.now() - cached.at < VOCABULARY_TTL_MS) return cached.promise;
  const config = ASSET_CONFIGS[category];
  const promise = (async () => {
    const { filterOptions } = await import("../../public/options.repository.js");
    const list = (key) => filterOptions(category, key, { all: true, limit: 500 });
    const optionKeys = [...Object.keys(config.options || {}), ...(config.condition?.optionKey ? [config.condition.optionKey] : [])];
    const [brands, types, ...optionLists] = await Promise.all([
      list(config.brandKey),
      config.type?.source === "catalogue" ? list(config.type.key) : [],
      ...optionKeys.map(list),
    ]);
    const options = Object.fromEntries(optionKeys.map((key, index) => [key, optionLists[index]]));
    const sellers = Object.entries(SELLER_TYPE_COPY_BY_CATEGORY[category] || {}).map(([value, { label }]) => ({ value, label }));
    return buildAssetVocabulary(category, { brands, types, sellers, options });
  })();
  cache.set(category, { at: Date.now(), promise });
  promise.catch(() => {
    if (cache.get(category)?.promise === promise) cache.delete(category);
  });
  return promise;
}

/**
 * Catalogue models for `phrase`: all of `brand`'s when it is known (model names may start with
 * the brand's word, "Falcon 7X"), else those starting with the phrase's first word.
 */
export async function findAssetModels(category, phrase, { brand = null } = {}) {
  const { filterOptions } = await import("../../public/options.repository.js");
  return filterOptions(category, ASSET_CONFIGS[category].modelKey, { q: brand ? null : phrase.split(" ")[0] || null, parent: brand?.slug || null, all: true, limit: 100 });
}
