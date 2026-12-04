import { parseQuery } from "./parseQuery.js";
import { PLACE_ALIASES } from "./rules.js";
import { comparable, compactAmount, normalizeText } from "./text.js";

/**
 * The smart search reader, step two: the place, the text search, and the rules that tie the
 * filters together. See docs/plans/2026-12-03-smart-search.md.
 *
 * `findLocations(phrase, { country, limit })` is the search-index adapter (searchIndex/index.js):
 * candidates best first, in the entity shape `/v1/public/locations` returns. A candidate it marks
 * `exact: true` (a typo of the whole name) or `prefix: true` (a typo of its first words) is accepted.
 */

/** Longest place name tried, in words, and the most lookups one query may cost. */
const LONGEST_PLACE = 4;
const MAX_LOOKUPS = 12;

const LAND_TYPES = new Set(["land", "farms"]);

/** "Dubai" names a city and an emirate: the city is what people mean. */
const LEVEL_RANK = { city: 0, community: 1, subcommunity: 2, state: 3, country: 4 };

function namesOf(entity) {
  return [entity.label, entity.name, entity.slug].filter(Boolean).map(comparable);
}

/**
 * How well `entity` answers `phrase`: 0 spelled as typed, 1 a typo the adapter corrected ("dubay"
 * → Dubai), 2 a longer name that starts with it ("dubai hills" → Dubai Hills Estate, two words or
 * more only), null no match. A place spelled exactly as typed always beats a corrected one.
 */
function matchQuality(entity, phrase) {
  const names = namesOf(entity);
  if (names.includes(phrase)) return 0;
  if (entity.exact === true) return 1;
  if (phrase.includes(" ") && (entity.prefix === true || names.some((name) => name.startsWith(`${phrase} `)))) return 2;
  return null;
}

/**
 * A one-word place with nothing listed may be an ordinary word ("pool" is also a region of the
 * Congo), so it counts only when it is a country, or a region or city in a country the site sells
 * in (`markets`, country slugs): "ajman" is a place, the Congo's Pool is not. Longer names and
 * places with listings always count.
 */
function plausiblePlace(entity, phrase, markets) {
  if (phrase.includes(" ") || Number(entity.listingCount) > 0 || entity.type === "country") return true;
  return ["state", "city"].includes(entity.type) && Boolean(markets?.has(entity.ancestors?.country?.slug));
}

function rankPlaces(candidates, phrase, country, markets) {
  return candidates
    .map((entity) => ({ entity, quality: matchQuality(entity, phrase) }))
    .filter((item) => item.quality !== null && plausiblePlace(item.entity, phrase, markets))
    .sort(
      (a, b) =>
        a.quality - b.quality ||
        (Number(b.entity.listingCount) || 0) - (Number(a.entity.listingCount) || 0) ||
        Number(b.entity.ancestors?.country?.slug === country) - Number(a.entity.ancestors?.country?.slug === country) ||
        (LEVEL_RANK[a.entity.type] ?? 9) - (LEVEL_RANK[b.entity.type] ?? 9)
    )
    .map((item) => item.entity);
}

/**
 * The first place named in the leftover words, longest name first ("dubai marina" before
 * "dubai"). One place per search; every word that is not part of it is kept for text search.
 */
export async function findPlace(segments, findLocations, { country, markets = null, reserved = null }) {
  let lookups = 0;
  let location = null;
  let alternatives = [];
  const leftovers = [];

  /** How many words starting at `index` name a place (0 when none do); the place is kept. */
  async function placeAt(tokens, index) {
    for (let size = Math.min(LONGEST_PLACE, tokens.length - index); size >= 1 && lookups < MAX_LOOKUPS; size -= 1) {
      const typed = tokens.slice(index, index + size).join(" ");
      // One or two letters are a word being typed ("ro" for Rolex), not a place; short names
      // people really type ("uk", "us") are in PLACE_ALIASES.
      if ((!PLACE_ALIASES[typed] && typed.length < 3) || /^[\d.,+-]+$/.test(typed)) continue;
      const phrase = PLACE_ALIASES[typed] || typed;
      lookups += 1;
      // A word that is a developer's name only counts as a place spelled exactly that way.
      const found = await findLocations(phrase, { country, limit: 8 });
      const ranked = rankPlaces(reserved?.has(phrase) ? found.filter((entity) => namesOf(entity).includes(phrase)) : found, phrase, country, markets);
      if (ranked.length) {
        [location, ...alternatives] = ranked;
        alternatives = alternatives.slice(0, 3);
        return size;
      }
    }
    return 0;
  }

  for (const tokens of segments) {
    let index = 0;
    while (index < tokens.length) {
      const size = location ? 0 : await placeAt(tokens, index);
      if (size) {
        index += size;
      } else {
        leftovers.push(tokens[index]);
        index += 1;
      }
    }
  }
  return { location, alternatives, leftovers };
}

function bathsLabel(values) {
  if (!values.length) return null;
  const numbers = values.map((value) => parseInt(value, 10));
  const plus = values[values.length - 1] === "8+" && values.length > 1 && numbers.every((n, i) => i === 0 || n === numbers[i - 1] + 1);
  if (plus) return `${numbers[0]}+ baths`;
  return `${values.join(", ")} ${values.length === 1 && values[0] === "1" ? "bath" : "baths"}`;
}

function bedsLabel(values) {
  if (!values.length) return null;
  const studio = values.includes("0");
  const counts = values.filter((value) => value !== "0");
  const numbers = counts.map((value) => parseInt(value, 10));
  let rooms = "";
  if (counts.length) {
    const plus = counts[counts.length - 1] === "8+" && counts.length > 1 && numbers.every((n, i) => i === 0 || n === numbers[i - 1] + 1);
    if (plus) rooms = `${numbers[0]}+ beds`;
    else rooms = `${counts.join(", ")} ${counts.length === 1 && counts[0] === "1" ? "bed" : "beds"}`;
  }
  return [studio ? "Studio" : null, rooms || null].filter(Boolean).join(", ");
}

/** "From 2,000 sqft", "1,000 – 2,000 sqft": sizes are read and shown in sqft. */
function areaLabel({ areaMin, areaMax }) {
  const sqft = (value) => `${Number(value).toLocaleString("en-US")} sqft`;
  if (areaMin !== null && areaMax !== null) return `${Number(areaMin).toLocaleString("en-US")} – ${sqft(areaMax)}`;
  if (areaMax !== null) return `Up to ${sqft(areaMax)}`;
  if (areaMin !== null) return `From ${sqft(areaMin)}`;
  return null;
}

export function priceLabel({ priceMin, priceMax, priceCurrency }) {
  const money = (value) => `${priceCurrency ? `${priceCurrency} ` : ""}${compactAmount(value)}`;
  if (priceMin !== null && priceMax !== null) return `${money(priceMin)} – ${money(priceMax)}`;
  if (priceMax !== null) return `Up to ${money(priceMax)}`;
  if (priceMin !== null) return `From ${money(priceMin)}`;
  return null;
}

/** The "understood" row, in the order the dropdown shows it. */
function chipsFor(understood, vocabulary) {
  const chips = [
    ["purpose", understood.purpose ? (understood.purpose === "rent" ? "Rent" : "Buy") : null],
    ["market", understood.market ? vocabulary.labels.market.get(understood.market) || understood.market : null],
    ["completionStatus", understood.completionStatus ? vocabulary.labels.completionStatus.get(understood.completionStatus) || understood.completionStatus : null],
    ["rentPeriod", understood.rentPeriod ? vocabulary.labels.rentPeriod.get(understood.rentPeriod) || understood.rentPeriod : null],
    ["propertySegment", understood.propertySegment && understood.propertySegmentTyped ? (understood.propertySegment === "commercial" ? "Commercial" : "Residential") : null],
    ["propertyType", understood.propertyType?.label || null],
    ["bedrooms", bedsLabel(understood.bedrooms)],
    ["bathrooms", bathsLabel(understood.bathrooms)],
    ["furnishing", understood.furnishing ? vocabulary.labels.furnishing?.get(understood.furnishing) || understood.furnishing : null],
    ["area", areaLabel(understood)],
    ["amenities", understood.amenities.map((value) => vocabulary.labels.amenities?.get(value) || value).join(", ") || null],
    ["developer", understood.developer?.label || null],
    ["location", understood.location?.label || understood.location?.name || null],
    ["price", priceLabel(understood)],
    ["keyword", understood.keyword ? `“${understood.keyword}”` : null],
  ];
  return chips.filter(([, label]) => label).map(([key, label]) => ({ key, label }));
}

/**
 * A developer named in the words no place took ("villa by emaar"). Places go first, so "Emaar
 * Beachfront" and "DAMAC Hills" stay places. Returns the developer and the words left.
 */
function findDeveloper(words, developers = []) {
  for (let size = Math.min(4, words.length); size >= 1; size -= 1) {
    for (let index = 0; index + size <= words.length; index += 1) {
      const phrase = words.slice(index, index + size).join(" ");
      const developer = developers.find((entry) => entry.phrase === phrase);
      if (developer) return { developer: { value: developer.value, label: developer.label }, words: [...words.slice(0, index), ...words.slice(index + size)] };
    }
  }
  return { developer: null, words };
}

/**
 * Reads `text` into filters. `purpose` is the Buy | Rent toggle's value: a purpose typed in the
 * text wins over it (owner decision D5). `country` (the visitor's, a slug) breaks ties between
 * places with the same name.
 */
export async function understandQuery(text, { vocabulary, findLocations = null, purpose: chosenPurpose = null, country = null, markets = null } = {}) {
  const parsed = parseQuery(text, vocabulary);
  const place = findLocations
    ? await findPlace(parsed.segments, findLocations, { country, markets, reserved: new Set((vocabulary.developers || []).map((entry) => entry.phrase)) })
    : { location: null, alternatives: [], leftovers: parsed.segments.flat() };

  const purpose = parsed.purpose || (parsed.rentPeriod ? "rent" : null) || chosenPurpose || null;
  // A developer is a New Launch filter, which is Buy only and not Resale: there the name stays text.
  const named = parsed.developer ? { developer: parsed.developer, words: place.leftovers } : findDeveloper(place.leftovers, vocabulary.developers);
  const developer = purpose !== "rent" && parsed.market !== "resale" ? named.developer : null;
  // A full name read early but not usable (Rent, Resale) goes back to the text search.
  const leftovers = developer ? named.words : parsed.developer ? [...place.leftovers, comparable(parsed.developer.label)] : place.leftovers;
  const type = parsed.propertyType ? vocabulary.types.get(parsed.propertyType) : null;
  // A type that belongs to one segment decides it; Plot and Whole Building ("both") keep the typed one.
  const typeSegment = type && type.segment && type.segment !== "both" ? type.segment : null;
  const rent = purpose === "rent";
  const offersYearly = vocabulary.rentPeriods.some((entry) => entry.value === "yearly");

  const understood = {
    purpose,
    propertySegment: typeSegment || parsed.propertySegment,
    propertySegmentTyped: Boolean(parsed.propertySegment),
    propertyType: type ? { value: type.value, label: type.label } : null,
    // Property Finder has no amenities for commercial property (0083), as in the filters.
    amenities: (typeSegment || parsed.propertySegment) === "commercial" ? [] : parsed.amenities,
    bedrooms: parsed.bedrooms,
    bathrooms: parsed.bathrooms,
    furnishing: parsed.furnishing,
    // Land and farms are measured by plot, which the built-up area filter does not cover.
    areaMin: LAND_TYPES.has(type?.value) ? null : parsed.areaMin,
    areaMax: LAND_TYPES.has(type?.value) ? null : parsed.areaMax,
    priceMin: parsed.priceMin,
    priceMax: parsed.priceMax,
    priceCurrency: parsed.priceCurrency,
    // Off plan, Ready and the market are Buy-only (0080), as in the filters; Rent gets a duration, Yearly unless typed.
    completionStatus: rent ? null : parsed.completionStatus,
    market: rent ? null : developer ? "new_launch" : parsed.market,
    developer,
    rentPeriod: rent ? parsed.rentPeriod || (offersYearly ? "yearly" : null) : null,
    location: place.location,
    keyword: [...parsed.keywordParts, ...leftovers].join(" ").trim() || null,
  };

  const chips = chipsFor(understood, vocabulary);
  delete understood.propertySegmentTyped;
  return {
    query: normalizeText(text),
    // The words no filter used (place and text-search words): what the dropdown's suggestions search.
    remainder: parsed.segments.map((tokens) => tokens.join(" ")).join(" "),
    understood,
    chips,
    alternatives: { location: place.alternatives },
  };
}
