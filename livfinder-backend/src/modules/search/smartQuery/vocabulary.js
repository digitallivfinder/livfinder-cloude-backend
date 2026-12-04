import { comparable } from "./text.js";
import { AMENITY_SYNONYMS, DEVELOPER_ALIASES, DEVELOPER_NAME_SUFFIXES, DEVELOPER_NAMES_READ_LATE, DEVELOPER_SHORT_NAME_EXCEPTIONS, FURNISHING_PHRASES, MARKET_PHRASES, PURPOSE_MISSPELLINGS, PURPOSE_PHRASES, RENT_PERIOD_PHRASES, SEGMENT_PHRASES, STATUS_PHRASES, TYPE_SYNONYMS } from "./rules.js";

/** "villa" ⇄ "villas", "duplex" ⇄ "duplexes", on the last word of a phrase. */
export function numberForms(phrase) {
  const words = phrase.split(" ");
  const last = words.pop();
  const stem = words.length ? `${words.join(" ")} ` : "";
  const forms = new Set([last, `${last}s`, `${last}es`]);
  if (last.endsWith("es")) forms.add(last.slice(0, -2));
  if (last.endsWith("s")) forms.add(last.slice(0, -1));
  return [...forms].filter((form) => form.length > 1).map((form) => `${stem}${form}`);
}

/** Phrase → value for the values the catalogue offers, longest phrase first. */
export function phraseIndex(table, offered) {
  return Object.entries(table)
    .filter(([value]) => offered.has(value))
    .flatMap(([value, phrases]) => phrases.map((phrase) => ({ phrase, value })))
    .sort((a, b) => b.phrase.length - a.phrase.length);
}

const valuesOf = (options = []) => new Set(options.map((option) => option.value).filter(Boolean));

/** The phrases of each [table, offered values] pair whose value is not offered, longest first. */
function unofferedPhrases(pairs) {
  return pairs
    .flatMap(([table, offered]) => Object.entries(table).filter(([value]) => !offered.has(value)))
    .flatMap(([value, phrases]) => phrases.map((phrase) => ({ phrase, value })))
    .sort((a, b) => b.phrase.length - a.phrase.length);
}
const labelsOf = (options = []) => new Map(options.map((option) => [option.value, option.label]));

/** A developer's name without its company word: "Emaar Properties" → "emaar", "Sobha Realty" → "sobha". */
function shortDeveloperName(name) {
  let short = comparable(name);
  for (const suffix of DEVELOPER_NAME_SUFFIXES) short = short.replace(new RegExp(`\\s+${suffix}$`), "");
  return short;
}

/**
 * Developer name → slug, longest first: full name, slug, short name and aliases. A short name two
 * developers share ("emaar" for Emaar Properties and Emaar Misr) goes to the one whose full name
 * it is closest to, the shorter full name.
 */
function developerPhrases(developers) {
  const phrases = new Map();
  // `early`: a full name of two words or more, read before places ("Sobha Realty", "Qatari Diar"),
  // unless the name is itself a place or plain phrase ("Dubai Properties").
  const add = (phrase, developer, { early = false } = {}) => {
    const current = phrases.get(phrase);
    const first = early && phrase.includes(" ") && !DEVELOPER_NAMES_READ_LATE.has(phrase);
    if (!current || developer.label.length < current.label.length) phrases.set(phrase, { ...developer, early: first || current?.early || false });
  };
  for (const developer of developers) {
    add(comparable(developer.label), developer, { early: true });
    add(comparable(developer.value), developer);
    const short = shortDeveloperName(developer.label);
    if (short && !DEVELOPER_SHORT_NAME_EXCEPTIONS.has(short)) add(short, developer);
    for (const alias of DEVELOPER_ALIASES[developer.value] || []) add(alias, developer);
  }
  return [...phrases]
    .map(([phrase, developer]) => ({ phrase, value: developer.value, label: developer.label, early: developer.early }))
    .sort((a, b) => b.phrase.split(" ").length - a.phrase.split(" ").length || b.phrase.length - a.phrase.length);
}

/**
 * What the reader may understand, built from the API's own option lists (owner rule: options come
 * from the backend). Pure, so tests can pass a fixed catalogue.
 *
 * `propertyTypes`: [{ value, label, segment }]; the others (amenities too): [{ value, label }].
 */
export function buildVocabulary({ propertyTypes = [], completionStatuses = [], markets = [], rentPeriods = [], segments = [], amenities = [], furnishings = [], developers = [] } = {}) {
  const types = new Map(propertyTypes.map((type) => [type.value, type]));
  const typePhrases = new Map();
  const addType = (phrase, value) => {
    for (const form of numberForms(comparable(phrase))) if (!typePhrases.has(form)) typePhrases.set(form, value);
  };
  for (const type of propertyTypes) {
    addType(type.label, type.value);
    addType(type.value, type.value);
  }
  for (const [value, synonyms] of Object.entries(TYPE_SYNONYMS)) {
    if (types.has(value)) synonyms.forEach((synonym) => addType(synonym, value));
  }

  const amenityValues = valuesOf(amenities);
  const amenityPhrases = new Map();
  for (const amenity of amenities) {
    for (const phrase of [amenity.label, amenity.value]) {
      for (const form of numberForms(comparable(phrase))) if (!amenityPhrases.has(form)) amenityPhrases.set(form, amenity.value);
    }
  }
  for (const [phrase, preferred] of Object.entries(AMENITY_SYNONYMS)) {
    const value = preferred.find((candidate) => amenityValues.has(candidate));
    if (value && !amenityPhrases.has(phrase)) amenityPhrases.set(phrase, value);
  }

  return {
    types,
    amenityPhrases: [...amenityPhrases].map(([phrase, value]) => ({ phrase, value })).sort((a, b) => b.phrase.length - a.phrase.length),
    typePhrases: [...typePhrases].map(([phrase, value]) => ({ phrase, value })).sort((a, b) => b.phrase.length - a.phrase.length),
    purposes: phraseIndex(
      Object.fromEntries(Object.entries(PURPOSE_PHRASES).map(([value, phrases]) => [value, [...phrases, ...PURPOSE_MISSPELLINGS[value]]])),
      new Set(["rent", "sale"])
    ),
    statuses: phraseIndex(STATUS_PHRASES, valuesOf(completionStatuses)),
    markets: phraseIndex(MARKET_PHRASES, valuesOf(markets)),
    rentPeriods: phraseIndex(RENT_PERIOD_PHRASES, valuesOf(rentPeriods)),
    furnishings: phraseIndex(FURNISHING_PHRASES, valuesOf(furnishings)),
    developers: developerPhrases(developers),
    // Words the reader knows for a status, market or rent period nothing is listed under right now
    // ("monthly" with only yearly rentals): kept as search words, never looked up as a place.
    unoffered: unofferedPhrases([
      [STATUS_PHRASES, valuesOf(completionStatuses)],
      [MARKET_PHRASES, valuesOf(markets)],
      [RENT_PERIOD_PHRASES, valuesOf(rentPeriods)],
      [FURNISHING_PHRASES, valuesOf(furnishings)],
    ]),
    // The segment list can come back short (only the segments in use), so the types' own segments count too.
    segments: phraseIndex(SEGMENT_PHRASES, new Set([...valuesOf(segments), ...propertyTypes.map((type) => type.segment).filter((segment) => segment && segment !== "both")])),
    labels: {
      amenities: labelsOf(amenities),
      completionStatus: labelsOf(completionStatuses),
      market: labelsOf(markets),
      rentPeriod: labelsOf(rentPeriods),
      furnishing: labelsOf(furnishings),
    },
  };
}

const VOCABULARY_TTL_MS = 10 * 60 * 1000;
let cached = { at: 0, promise: null };

/**
 * The real-estate vocabulary from the option lists, kept for 10 minutes. A failed load is not
 * kept, so the next request tries again.
 */
export function loadVocabulary() {
  if (cached.promise && Date.now() - cached.at < VOCABULARY_TTL_MS) return cached.promise;
  const promise = (async () => {
    const { filterOptions } = await import("../../public/options.repository.js");
    const options = (key, extra = {}) => filterOptions("real-estate", key, { limit: 500, ...extra });
    const [propertyTypes, completionStatuses, markets, rentPeriods, segments, amenities, furnishings, developers] = await Promise.all([
      options("propertyType", { all: true }),
      options("completionStatus"),
      options("market"),
      options("rentPeriod"),
      options("propertySegment"),
      options("amenities"),
      options("furnishing"),
      // Developers with developments, as the New Launch developer menu offers them.
      import("../../projects/projects.repository.js").then(({ projectFilterOptions }) => projectFilterOptions("developer", { limit: 500 })),
    ]);
    return buildVocabulary({
      propertyTypes, completionStatuses, markets, rentPeriods, segments, amenities, furnishings,
      developers: developers.filter((developer) => Number(developer.count) > 0),
    });
  })();
  cached = { at: Date.now(), promise };
  promise.catch(() => {
    if (cached.promise === promise) cached = { at: 0, promise: null };
  });
  return promise;
}
