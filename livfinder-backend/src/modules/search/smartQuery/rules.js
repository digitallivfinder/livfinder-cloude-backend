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
  off_plan: ["under construction", "off plan", "offplan", "pre construction", "preconstruction", "pre launch"],
  ready: ["ready to move in", "ready to move", "move in ready", "handed over", "completed", "ready"],
};

export const MARKET_PHRASES = {
  new_launch: ["new developments", "new development", "new launches", "new launch", "new projects", "new project", "new builds", "new build", "new built"],
  resale: ["secondary market", "resale", "re sale"],
};

export const RENT_PERIOD_PHRASES = {
  yearly: ["per annum", "per year", "a year", "annually", "annual", "yearly"],
  half_yearly: ["half yearly", "semi annual"],
  quarterly: ["quarterly"],
  monthly: ["per month", "a month", "monthly", "month"],
  weekly: ["per week", "a week", "weekly"],
  daily: ["per day", "a day", "per night", "nightly", "daily"],
};

/** Furnishing (listings.schemas.js enum), by value; "semi furnished" before "furnished". */
export const FURNISHING_PHRASES = {
  furnished: ["fully furnished", "furnished"],
  unfurnished: ["unfurnished", "not furnished", "non furnished"],
  semi_furnished: ["semi furnished", "semifurnished", "part furnished", "partly furnished", "partially furnished"],
  fully_fitted: ["fully fitted", "fitted out"],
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
  apartments: [
    "flat", "flats", "condo", "condos", "apt", "apts", "apart", "appt", "aprt", "aparts", "condominium", "loft", "simplex",
    "studio flat", "co op", "coop", "hdb",
  ],
  villas: [
    "house", "houses", "mansion", "chalet", "cottage", "chateau", "castle", "cabin", "farmhouse", "farm house", "detached house",
    "semi detached house", "detached villa", "semi detached villa", "standalone villa", "independent villa", "independent house",
    "single family home", "single family house", "family home", "estate home", "manor", "manor house", "riad", "finca",
  ],
  townhouses: ["townhome", "townhomes", "town house", "town houses", "terraced house", "terrace house", "row house", "end of terrace", "brownstone"],
  duplexes: ["maisonette", "triplex"],
  land: ["plot", "plots", "land plot", "land plots", "vacant land", "residential plot", "commercial plot", "industrial land", "industrial plot"],
  "office-spaces": ["office", "offices", "office space", "office spaces"],
  retail: ["retail space", "retail spaces", "retail unit"],
  shops: ["shop", "store", "stores", "retail shop"],
  warehouses: ["storage unit", "storage units", "godown", "logistics space"],
  "show-rooms": ["showroom", "showrooms", "show room"],
  "hotel-apartments": ["serviced apartment", "serviced apartments", "hotel apartment", "serviced residence"],
  "co-working-spaces": ["coworking", "co working", "coworking space", "shared office"],
  "business-centres": ["business center", "business centers"],
  buildings: ["whole building", "building", "entire building", "residential building", "commercial building"],
  "bulk-sale-units": ["bulk units", "bulk unit"],
  "labor-camps": ["labour camp", "labour camps", "labor camp"],
  farms: ["farmland", "agricultural land"],
  penthouses: ["sky villa", "sky villas", "skyvilla"],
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
  parking: ["covered-parking", "parking"],
  "covered parking": ["covered-parking", "parking"],
  "car park": ["covered-parking", "parking"],
  garage: ["covered-parking", "parking"],
  "private garden": ["private-garden"],
  "private pool": ["private-pool"],
  "shared pool": ["shared-pool"],
  "communal pool": ["shared-pool"],
  "infinity pool": ["private-pool", "shared-pool"],
  "private gym": ["private-gym"],
  "pet friendly": ["pets-allowed"],
  "pets allowed": ["pets-allowed"],
  "pets ok": ["pets-allowed"],
  "pet allowed": ["pets-allowed"],
  pets: ["pets-allowed"],
  "central ac": ["central-a-c"],
  "central air": ["central-a-c"],
  "central air conditioning": ["central-a-c"],
  "air conditioning": ["central-a-c"],
  concierge: ["concierge-service"],
  jacuzzi: ["private-jacuzzi"],
  "hot tub": ["private-jacuzzi"],
  whirlpool: ["private-jacuzzi"],
  spa: ["shared-spa"],
  "kids play area": ["childrens-play-area"],
  "play area": ["childrens-play-area"],
  playground: ["childrens-play-area"],
  "childrens play area": ["childrens-play-area"],
  "kids pool": ["childrens-pool"],
  bbq: ["barbecue-area"],
  barbecue: ["barbecue-area"],
  "bbq area": ["barbecue-area"],
  "maid quarters": ["maids-room", "maid-room"],
  maid: ["maids-room", "maid-room"],
  "maid's room": ["maids-room", "maid-room"],
  "maids quarters": ["maids-room", "maid-room"],
  "helper room": ["maids-room", "maid-room"],
  "study room": ["study"],
  "walk in wardrobe": ["walk-in-closet"],
  "built in wardrobe": ["built-in-wardrobes"],
  wardrobes: ["built-in-wardrobes"],
  "kitchen appliances": ["built-in-kitchen-appliances"],
  "fitted kitchen": ["built-in-kitchen-appliances"],
  "lake view": ["view-of-water"],
  "ocean view": ["view-of-water", "sea-view"],
  "marina view": ["view-of-water", "sea-view"],
  "canal view": ["view-of-water"],
  "creek view": ["view-of-water"],
  "landmark view": ["view-of-landmark"],
  "burj view": ["view-of-landmark"],
  "burj khalifa view": ["view-of-landmark"],
  balconies: ["balcony"],
};

/** Words that carry no filter: dropped before places are looked up. */
export const STOP_WORDS = new Set([
  "a", "an", "the", "in", "at", "near", "nearby", "for", "with", "and", "or", "of", "on", "to", "by", "from", "around",
  "property", "properties", "listing", "listings", "home", "homes", "real", "estate", "luxury", "luxurious",
  "best", "cheap", "nice", "find", "show", "me", "i", "want", "need", "looking", "search", "area", "areas", "located",
  "location", "per", "bed", "beds", "bedroom", "bedrooms", "&",
  // What people type around a search that is not a filter ("I am looking for a family home").
  "am", "im", "is", "are", "was", "we", "our", "my", "you", "your", "us", "please", "can", "could", "would", "like", "what",
  "which", "where", "any", "some", "there", "available", "good", "great", "beautiful", "stunning", "amazing", "lovely",
  "perfect", "dream", "spacious", "modern", "brand", "family", "affordable", "budget", "investment", "invest", "roi", "high",
  "yield", "type", "space", "spaces", "close", "within", "next", "list", "plus",
  "developer", "developers", "developed", "builder", "built",
]);

/**
 * Developers are known by their name without the company word ("Emaar" for Emaar Properties).
 * These words are dropped from a developer's name to make that short name.
 */
export const DEVELOPER_NAME_SUFFIXES = [
  "properties", "property", "developments", "development", "developers", "developer", "realty", "real estate",
  "group", "company", "companies", "holding", "holdings", "llc",
];

/** Short names that are also everyday or place words, so only the full name counts ("Dubai Properties"). */
export const DEVELOPER_SHORT_NAME_EXCEPTIONS = new Set(["dubai", "select", "related", "red sea", "eagle hills"]);

/** Developers whose full name is also a place or a plain phrase ("Dubai Properties"): read only after places. */
export const DEVELOPER_NAMES_READ_LATE = new Set(["dubai properties", "eagle hills"]);

/** Other names for developers, by slug. */
export const DEVELOPER_ALIASES = {
  "majid-al-futtaim": ["maf"],
  "damac-properties": ["damac"],
  "emaar-properties": ["emaar"],
};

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
  rak: "ras al khaimah",
  "mbr city": "mohammed bin rashid city",
  mbr: "mohammed bin rashid city",
  "meydan city": "meydan",
  dip: "dubai investments park",
  "st tropez": "saint tropez",
  "st. tropez": "saint tropez",
  "st moritz": "st. moritz",
  "st barts": "saint barthelemy",
  "st barths": "saint barthelemy",
  jumeira: "jumeirah",
  "the pearl qatar": "the pearl island",
  "pearl qatar": "the pearl island",
  "the pearl": "the pearl island",
  munchen: "munich",
  münchen: "munich",
  koln: "cologne",
  köln: "cologne",
  wien: "vienna",
  roma: "rome",
  milano: "milan",
  firenze: "florence",
  venezia: "venice",
  napoli: "naples",
  lisboa: "lisbon",
  sevilla: "seville",
  genève: "geneva",
  geneve: "geneva",
  moskva: "moscow",
  bombay: "mumbai",
  madras: "chennai",
  calcutta: "kolkata",
  bangalore: "bengaluru",
  peking: "beijing",
  "ho chi minh": "ho chi minh city",
  saigon: "ho chi minh city",
  la: "los angeles",
  sf: "san francisco",
  dc: "washington",
  "washington dc": "washington",
  "the hamptons": "east hampton",
  hamptons: "east hampton",
  "french riviera": "provence alpes côte dazur",
  "cote dazur": "provence alpes côte dazur",
  "côte dazur": "provence alpes côte dazur",
  mallorca: "balearic islands",
  majorca: "balearic islands",
  algarve: "faro",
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
  INR: ["inr", "rupees", "rupee", "₹"],
  CHF: ["chf", "swiss francs", "francs", "franc"],
  OMR: ["omr"],
  BHD: ["bhd"],
  KWD: ["kwd"],
  EGP: ["egp"],
  TRY: ["lira", "₺"],
  CAD: ["cad"],
  AUD: ["aud"],
  SGD: ["sgd"],
  HKD: ["hkd"],
  JPY: ["jpy", "yen", "¥"],
  CNY: ["cny", "rmb", "yuan"],
  MXN: ["mxn", "pesos"],
  ZAR: ["zar", "rand"],
  THB: ["thb", "baht"],
  RUB: ["rub", "roubles", "rubles"],
};

export const AMOUNT_UNITS = {
  k: 1e3, thousand: 1e3, thousands: 1e3,
  m: 1e6, mn: 1e6, mil: 1e6, mill: 1e6, million: 1e6, millions: 1e6,
  b: 1e9, bn: 1e9, billion: 1e9, billions: 1e9,
  lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5,
  crore: 1e7, crores: 1e7, cr: 1e7,
};
