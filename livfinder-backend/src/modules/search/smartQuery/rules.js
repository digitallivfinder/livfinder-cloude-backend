/**
 * The words the smart search reader knows, by the filter value they mean.
 *
 * Every value here is checked against the option lists the API serves before it is used (owner
 * rule: options come from the backend). A phrase whose value the catalogue does not hold is
 * simply not understood and stays in the text, so nothing here can invent a filter.
 */

export const PURPOSE_PHRASES = {
  rent: ["for rent", "to rent", "to let", "for lease", "rentals", "rental", "renting", "rent", "leasing", "lease"],
  sale: ["for sale", "to buy", "for purchase", "purchasing", "purchase", "buying", "buy", "sale"],
};

/**
 * Misspellings too short for typo matching (words under 4 letters get none), seen in real
 * searches ("rnt a flat in ajman", 2026-12-03). Longer ones ("rentel", "purchse") are caught by
 * typo matching against PURPOSE_PHRASES.
 */
export const PURPOSE_MISSPELLINGS = {
  rent: ["rnt", "rnet", "retn", "rnet", "reant"],
  sale: ["bye", "byu", "buuy"],
};

export const STATUS_PHRASES = {
  off_plan: ["under construction", "off plan", "offplan"],
  ready: ["ready to move in", "ready to move", "move in ready", "handed over", "completed", "ready"],
};

export const MARKET_PHRASES = {
  new_launch: ["new developments", "new development", "new launches", "new launch", "new projects", "new project"],
  resale: ["secondary market", "resale", "re sale"],
};

export const RENT_PERIOD_PHRASES = {
  yearly: ["per annum", "per year", "a year", "annually", "annual", "yearly"],
  half_yearly: ["half yearly", "semi annual"],
  quarterly: ["quarterly"],
  monthly: ["per month", "a month", "monthly"],
  weekly: ["per week", "a week", "weekly"],
  daily: ["per day", "a day", "per night", "nightly", "daily"],
};

export const SEGMENT_PHRASES = {
  commercial: ["commercial"],
  residential: ["residential"],
};

/**
 * Other names for property types, by the type's slug. A type's own label and slug (singular and
 * plural) are always understood; these add what people type instead.
 */
export const TYPE_SYNONYMS = {
  apartments: ["flat", "flats", "condo", "condos", "apt", "apts", "apart", "appt", "aprt", "aparts"],
  villas: ["house", "houses"],
  townhouses: ["townhome", "townhomes", "town house", "town houses"],
  land: ["plot", "plots", "land plot", "land plots"],
  "office-spaces": ["office", "offices"],
  shops: ["shop"],
  "show-rooms": ["showroom", "showrooms"],
  "hotel-apartments": ["serviced apartment", "serviced apartments", "hotel apartment"],
  "co-working-spaces": ["coworking", "co working", "coworking space"],
  buildings: ["whole building", "building"],
  "labor-camps": ["labour camp", "labour camps"],
};

/**
 * Short words for amenities, each with the amenity values it may mean in order of preference.
 * The first one the catalogue offers is used ("pool" → Private Pool, or Shared Pool when that is
 * all there is). Amenity labels and slugs are always understood as well.
 */
export const AMENITY_SYNONYMS = {
  pool: ["private-pool", "shared-pool"],
  "swimming pool": ["private-pool", "shared-pool"],
  gym: ["private-gym", "shared-gym"],
  garden: ["private-garden", "shared-garden"],
  "sea view": ["sea-view", "view-of-water"],
  "water view": ["view-of-water", "sea-view"],
  "maid room": ["maids-room", "maid-room"],
  "maids room": ["maids-room", "maid-room"],
  furnished: ["furnished"],
  parking: ["covered-parking", "parking"],
};

/** Words that carry no filter: dropped before places are looked up. */
export const STOP_WORDS = new Set([
  "a", "an", "the", "in", "at", "near", "nearby", "for", "with", "and", "or", "of", "on", "to", "by", "from", "around",
  "property", "properties", "listing", "listings", "home", "homes", "real", "estate", "luxury", "luxurious",
  "best", "cheap", "nice", "find", "show", "me", "i", "want", "need", "looking", "search", "area", "areas", "located",
  "location", "per", "bed", "beds", "bedroom", "bedrooms", "&",
]);

/** Short names people type for places, read as the place's full name. */
export const PLACE_ALIASES = {
  uae: "united arab emirates",
  usa: "united states",
  us: "united states",
  uk: "united kingdom",
  ksa: "saudi arabia",
  dxb: "dubai",
  nyc: "new york",
  jvc: "jumeirah village circle",
  jvt: "jumeirah village triangle",
  jlt: "jumeirah lake towers",
  jbr: "jumeirah beach residence",
  difc: "dubai international financial centre",
  palm: "palm jumeirah",
  "the palm": "palm jumeirah",
  downtown: "downtown dubai",
};

export const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

/** Currency words and symbols, by ISO code. */
export const CURRENCY_WORDS = {
  AED: ["aed", "dirhams", "dirham", "dhs", "dh"],
  USD: ["usd", "dollars", "dollar", "$"],
  EUR: ["eur", "euros", "euro", "€"],
  GBP: ["gbp", "pounds", "pound", "£"],
  SAR: ["sar", "riyals", "riyal"],
  QAR: ["qar"],
  INR: ["inr", "rupees", "rupee"],
};

export const AMOUNT_UNITS = {
  k: 1e3, thousand: 1e3, thousands: 1e3,
  m: 1e6, mn: 1e6, mil: 1e6, mill: 1e6, million: 1e6, millions: 1e6,
  b: 1e9, bn: 1e9, billion: 1e9, billions: 1e9,
};
