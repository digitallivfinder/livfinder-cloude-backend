import { AMOUNT_UNITS, CURRENCY_WORDS, NUMBER_WORDS, STOP_WORDS } from "./rules.js";
import { BREAK, editDistance, normalizeText, segmentsOf, typoAllowance } from "./text.js";

/**
 * The smart search reader, step one: the filters a sentence states outright.
 *
 * "3 bed villa for rent in dubai marina under 5m" → Rent, Villa, 3 beds, up to 5M, and the words
 * left for the place lookup ("dubai marina"). Pure: no database, no network. `understandQuery`
 * resolves the place and turns what is left into a text search.
 *
 * Every match is cut out of the text and replaced by a break, so the remaining words are only
 * the ones not understood yet, and a place name is never glued together across a removed part.
 */

export const B = "(?<![\\p{L}\\p{N}])";
export const E = "(?![\\p{L}\\p{N}])";
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const phrasePattern = (phrase) => phrase.split(" ").map(escape).join("\\s+");
const alternation = (words) => [...words].sort((a, b) => b.length - a.length).map(phrasePattern).join("|");

const CURRENCY_CODES = new Map(Object.entries(CURRENCY_WORDS).flatMap(([code, words]) => words.map((word) => [word, code])));
const CURRENCY = `(?:${alternation(CURRENCY_CODES.keys())})`;
const UNIT = `(?:${alternation(Object.keys(AMOUNT_UNITS))})`;
const NUM = "\\d+(?:[.,]\\d+)*";

/** An amount with its optional currency (before or after) and unit; groups prefixed by `p`. */
const amount = (p) =>
  `(?:(?<${p}c>${CURRENCY})\\s*)?(?<${p}n>${NUM})\\s*(?<${p}u>${UNIT})?${E}(?:\\s*(?<${p}d>${CURRENCY})${E})?`;

/** Size units, by what one of them is in square feet (the area filter's unit). */
const AREA_UNITS = [
  ["(?:sq\\s*\\.?\\s*f(?:ee)?t|sqft|sq\\s*fts?|square\\s+f(?:ee|oo)t|ft2|sf)", 1],
  ["(?:sq\\s*\\.?\\s*m(?:trs?|eters?|etres?)?|sqm|square\\s+met(?:er|re)s?|m2)", 10.7639104],
  ["(?:acres?)", 43560],
  ["(?:hectares?|ha)", 107639.104],
];
const AREA_UNIT = `(?:${AREA_UNITS.map(([pattern]) => pattern).join("|")})`;
const AREA_AMOUNT = (p) => `(?<${p}n>\\d+(?:[.,]\\d+)*)\\s*(?<${p}u>${AREA_UNIT})${E}`;
// "bed rooms" as two words and "deb" (a swapped "bed") came from real searches (2026-12-03).
const BED_WORD = "(?:bed\\s+rooms?|bedrooms?|bedroomed|beds?|deb|bdrms?|bdr|bds?|brs?|bhk|b\\s?r)";
const BED_NUM = `(?:\\d{1,2}|${Object.keys(NUMBER_WORDS).join("|")})`;
const BATH_WORD = "(?:(?:full\\s+)?(?:bath\\s+rooms?|bathrooms?|baths?)|bthrms?|bth|ba)";
// "2.5 baths": the half bath is not a filter, so it reads as 2.
const BATH_NUM = `${BED_NUM}(?:[.,]5)?`;

const PATTERNS = {
  areaRange: new RegExp(`${B}(?:between\\s+)?(?<an>\\d+(?:[.,]\\d+)*)\\s*(?<au>${AREA_UNIT})?\\s*(?:-|to|and)\\s*${AREA_AMOUNT("b")}`, "gu"),
  areaMax: new RegExp(`${B}(?:under|below|less\\s+than|smaller\\s+than|max|maximum|up\\s*to)\\s*${AREA_AMOUNT("a")}`, "gu"),
  areaMin: new RegExp(`${B}(?:over|above|more\\s+than|bigger\\s+than|larger\\s+than|min|minimum|from|at\\s+least)?\\s*${AREA_AMOUNT("a")}`, "gu"),
  // Portugal's T3, Turkey's 3+1 (bedrooms + living room), France's 4 pièces (rooms: one is the living room).
  bedT: new RegExp(`${B}t(?<a>\\d)${E}`, "gu"),
  bedPlusOne: new RegExp(`${B}(?<a>\\d)\\s*\\+\\s*1${E}`, "gu"),
  bedPieces: new RegExp(`${B}(?<a>\\d)\\s*(?:pi[eè]ces?|pcs)${E}`, "gu"),
  bedRange: new RegExp(`${B}(?<a>${BED_NUM})\\s*(?:-|to|or)\\s*(?<b>${BED_NUM})\\s*${BED_WORD}${E}`, "gu"),
  bedPlus: new RegExp(`${B}(?:(?<a>${BED_NUM})\\s*\\+|(?:at\\s+least|min|minimum)\\s+(?<b>${BED_NUM}))\\s*${BED_WORD}${E}`, "gu"),
  bed: new RegExp(`${B}(?<a>${BED_NUM})\\s*${BED_WORD}${E}`, "gu"),
  bathRange: new RegExp(`${B}(?<a>${BATH_NUM})\\s*(?:-|to|or)\\s*(?<b>${BATH_NUM})\\s*${BATH_WORD}${E}`, "gu"),
  bathPlus: new RegExp(`${B}(?:(?<a>${BATH_NUM})\\s*\\+|(?:at\\s+least|min|minimum)\\s+(?<b>${BATH_NUM}))\\s*${BATH_WORD}${E}`, "gu"),
  bath: new RegExp(`${B}(?<a>${BATH_NUM})\\s*${BATH_WORD}${E}`, "gu"),
  studio: new RegExp(`${B}studios?${E}`, "gu"),
  priceBetween: new RegExp(`${B}between\\s+${amount("a")}\\s*(?:and|-|to)\\s*${amount("b")}`, "gu"),
  priceRange: new RegExp(`${B}(?:from\\s+)?${amount("a")}\\s*(?:-|to)\\s*${amount("b")}`, "gu"),
  priceMax: new RegExp(
    `${B}(?:under|below|less\\s+than|lower\\s+than|not\\s+more\\s+than|max|maximum|up\\s*to|within|budget(?:\\s+of)?)\\s*${amount("a")}`,
    "gu"
  ),
  priceMin: new RegExp(`${B}(?:over|above|more\\s+than|min|minimum|from|starting(?:\\s+(?:at|from))?|at\\s+least)\\s*${amount("a")}`, "gu"),
  priceBare: new RegExp(`${B}${amount("a")}`, "gu"),
};

/** "1,250,000" / "1.250.000" / "2,5" → a number. */
function readNumber(text) {
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) return Number(text.replace(/,/g, ""));
  if (/^\d{1,3}(\.\d{3}){2,}$/.test(text)) return Number(text.replace(/\./g, ""));
  return Number(text.replace(/,/g, "."));
}

/** An amount's groups → { value, currency, stated } ("stated": a unit or currency was typed). */
function readAmount(groups, p, inheritedUnit = null) {
  const unit = groups[`${p}u`] || inheritedUnit;
  const currencyWord = groups[`${p}c`] || groups[`${p}d`];
  const base = readNumber(groups[`${p}n`]);
  if (!Number.isFinite(base)) return null;
  return {
    value: Math.round(base * (unit ? AMOUNT_UNITS[unit.replace(/\s+/g, "")] || 1 : 1)),
    // Lakh and crore are Indian amounts: rupees unless another currency is typed.
    currency: currencyWord ? CURRENCY_CODES.get(currencyWord.replace(/\s+/g, " ")) || null : INDIAN_UNITS.has(unit) ? "INR" : null,
    stated: Boolean(unit || currencyWord),
  };
}

/**
 * Whether an amount reads as a price: a unit or currency was typed, or it is too big to be
 * anything else. Numbers in the 1000s are left alone — they are as likely a size or a year.
 */
const isPrice = (amount, { minimum = 10000 } = {}) => Boolean(amount) && amount.value > 0 && (amount.stated || amount.value >= minimum);

const bedNumber = (text) => (/^\d+([.,]5)?$/.test(text) ? Math.floor(Number(text.replace(",", "."))) : NUMBER_WORDS[text]);

const INDIAN_UNITS = new Set(["lakh", "lakhs", "lac", "lacs", "crore", "crores", "cr"]);

/** A size's groups → square feet. */
function readArea(groups, p, inheritedUnit = null) {
  const unit = groups[`${p}u`] || inheritedUnit;
  const number = readNumber(groups[`${p}n`]);
  const [, perUnit] = AREA_UNITS.find(([pattern]) => new RegExp(`^${pattern}$`, "u").test(unit)) || [];
  return Number.isFinite(number) && perUnit ? Math.round(number * perUnit) : null;
}
const bedValue = (count) => (count >= 8 ? "8+" : String(count));
const bedsBetween = (from, to) => {
  const values = [];
  for (let count = Math.min(from, to); count <= Math.min(Math.max(from, to), 8); count += 1) values.push(bedValue(count));
  return values;
};

/**
 * Cuts every phrase of `index` out of `text`. The phrase that comes first in the text decides
 * the value; the others are dropped too ("buy or rent" is not a text search).
 */
export function takePhrases(text, index) {
  let first = null;
  let rest = text;
  for (const { phrase, value } of index) {
    const pattern = new RegExp(`${B}${phrasePattern(phrase)}${E}`, "gu");
    // Positions are read on the text as it came in, so every phrase is measured the same way.
    for (const match of text.matchAll(pattern)) {
      if (!first || match.index < first.position) first = { position: match.index, value };
    }
    rest = rest.replace(pattern, ` ${BREAK} `);
  }
  return { text: rest, value: first?.value ?? null };
}

/**
 * The first name from `phrases` ([{ phrase, value }], longest first) found in `text`, by exact
 * phrase; other names stay in the text. When none is named exactly, a word close to a one-word
 * name ("vila", "porshe") counts, if it starts with the same letter — which keeps place names like
 * "Sands" from reading as "Lands". Shared by property types, car makes and the like; `allowance`
 * (word → typos allowed) lets a closed list of names, like car makes, accept a little more.
 */
export function takeNamed(text, phrases, { allowance = typoAllowance } = {}) {
  const hits = [];
  for (const { phrase, value } of phrases) {
    const pattern = new RegExp(`${B}${phrasePattern(phrase)}${E}`, "gu");
    for (const match of text.matchAll(pattern)) hits.push({ position: match.index, length: match[0].length, value });
  }
  if (hits.length) {
    hits.sort((a, b) => a.position - b.position || b.length - a.length);
    const value = hits[0].value;
    let rest = text;
    for (const { phrase, value: other } of phrases) {
      if (other === value) rest = rest.replace(new RegExp(`${B}${phrasePattern(phrase)}${E}`, "gu"), ` ${BREAK} `);
    }
    return { text: rest, value };
  }

  const singleWords = phrases.filter(({ phrase }) => !phrase.includes(" "));
  let best = null;
  for (const match of text.matchAll(/\p{L}{4,}/gu)) {
    const word = match[0];
    if (STOP_WORDS.has(word)) continue;
    for (const { phrase, value } of singleWords) {
      if (phrase[0] !== word[0]) continue;
      const allowed = allowance(phrase.length < word.length ? phrase : word);
      const distance = editDistance(word, phrase);
      if (distance > 0 && distance <= allowed && (!best || distance < best.distance)) best = { distance, value, word, position: match.index };
    }
  }
  if (!best) return { text, value: null };
  return {
    text: `${text.slice(0, best.position)} ${BREAK} ${text.slice(best.position + best.word.length)}`,
    value: best.value,
  };
}

/** The property type: see takeNamed. */
function takeType(text, vocabulary) {
  return takeNamed(text, vocabulary.typePhrases);
}

/** Every amenity named (by label, slug or AMENITY_SYNONYMS), in the order typed. */
function takeAmenities(text, vocabulary) {
  const hits = [];
  let rest = text;
  for (const { phrase, value } of vocabulary.amenityPhrases || []) {
    const pattern = new RegExp(`${B}${phrasePattern(phrase)}${E}`, "gu");
    for (const match of rest.matchAll(pattern)) hits.push({ position: match.index, value });
    rest = rest.replace(pattern, ` ${BREAK} `);
  }
  const values = [...new Set(hits.sort((a, b) => a.position - b.position).map((hit) => hit.value))];
  return { text: rest, values };
}

/** Cuts the matches of `pattern` out of `text`, letting `read` keep (true) or skip (false) each. */
export function take(text, pattern, read) {
  return text.replace(pattern, (...args) => {
    const groups = args[args.length - 1];
    return read(groups, args[0]) === false ? args[0] : ` ${BREAK} `;
  });
}

/**
 * Prices, in every form the reader knows ("under 5m", "from 500k", "2-3m", "between 2 and 3
 * million", a bare "5m"), cut out of `text`. Shared by every category's reader.
 */
export function takePrices(input) {
  let text = input;
  const price = { min: null, max: null, currency: null };
  const setCurrency = (...amounts) => {
    price.currency = price.currency || amounts.find((item) => item?.currency)?.currency || null;
  };
  const readRange = (groups) => {
    const high = readAmount(groups, "b");
    const low = readAmount(groups, "a", groups.au ? null : groups.bu);
    if (price.min !== null || price.max !== null || !isPrice(low, { minimum: 1000 }) || !isPrice(high, { minimum: 1000 })) return false;
    if (!low.stated && !high.stated) return false;
    price.min = Math.min(low.value, high.value);
    price.max = Math.max(low.value, high.value);
    setCurrency(low, high);
    return true;
  };
  text = take(text, PATTERNS.priceBetween, readRange);
  text = take(text, PATTERNS.priceRange, readRange);
  text = take(text, PATTERNS.priceMax, (groups) => {
    const max = readAmount(groups, "a");
    if (price.max !== null || !isPrice(max, { minimum: 1000 })) return false;
    price.max = max.value;
    setCurrency(max);
    return true;
  });
  text = take(text, PATTERNS.priceMin, (groups) => {
    const min = readAmount(groups, "a");
    if (price.min !== null || !isPrice(min, { minimum: 1000 })) return false;
    price.min = min.value;
    setCurrency(min);
    return true;
  });
  // A price with no word before it ("villa dubai 5m") is what the buyer can spend: a ceiling.
  text = take(text, PATTERNS.priceBare, (groups) => {
    const max = readAmount(groups, "a");
    if (price.max !== null || !isPrice(max)) return false;
    price.max = max.value;
    setCurrency(max);
    return true;
  });

  return { text, priceMin: price.min, priceMax: price.max, priceCurrency: price.currency };
}

/**
 * "nice" is a filler word ("nice villa") and a city: the city when a place word comes before it
 * ("in nice", "near nice") or it is all that is left.
 */
function isPlaceWord(tokens, index, alone) {
  return tokens[index] === "nice" && (alone || ["in", "near", "at", "around"].includes(tokens[index - 1]));
}

/**
 * Reads `input` against `vocabulary` (see buildVocabulary). Returns the filters it states, the
 * word groups left for the place lookup (`segments`), and parts kept as text search as typed
 * (`keywordParts`, e.g. "2000 sqft", which is not a filter here).
 */
export function parseQuery(input, vocabulary) {
  // "brand new" says nothing a filter can hold, and "new" alone must stay for New York.
  let text = normalizeText(input).replace(/(?<![\p{L}\p{N}])brand\s+new(?![\p{L}\p{N}])/gu, ` ${BREAK} `);
  const keywordParts = [];
  // A developer's full name before anything else can take its words ("Sobha Realty", "Red Sea Global").
  let developer = null;
  for (const entry of (vocabulary.developers || []).filter((item) => item.early)) {
    text = text.replace(new RegExp(`${B}${phrasePattern(entry.phrase)}${E}`, "gu"), () => {
      developer = developer || { value: entry.value, label: entry.label };
      return ` ${BREAK} `;
    });
  }
  const bedrooms = new Set();
  const bathrooms = new Set();
  const area = { min: null, max: null };

  // Sizes first, so "2000 sqft" is never read as a price. A size on its own is the smallest wanted.
  text = take(text, PATTERNS.areaRange, (groups) => {
    const low = readArea(groups, "a", groups.bu);
    const high = readArea(groups, "b");
    if (area.min !== null || area.max !== null || !low || !high) return false;
    [area.min, area.max] = [Math.min(low, high), Math.max(low, high)];
    return true;
  });
  text = take(text, PATTERNS.areaMax, (groups) => {
    if (area.max !== null) return false;
    area.max = readArea(groups, "a");
    return area.max !== null;
  });
  text = take(text, PATTERNS.areaMin, (groups) => {
    if (area.min !== null) return false;
    area.min = readArea(groups, "a");
    return area.min !== null;
  });

  text = take(text, PATTERNS.bedT, (groups) => {
    bedrooms.add(bedValue(Number(groups.a)));
  });
  text = take(text, PATTERNS.bedPlusOne, (groups) => {
    bedrooms.add(bedValue(Number(groups.a)));
  });
  text = take(text, PATTERNS.bedPieces, (groups) => {
    if (Number(groups.a) < 1) return false;
    bedrooms.add(bedValue(Number(groups.a) - 1));
  });

  // Bathrooms, then bedrooms, before prices, so "2-3 beds" is never read as a price range.
  text = take(text, PATTERNS.bathRange, (groups) => {
    bedsBetween(bedNumber(groups.a), bedNumber(groups.b)).forEach((value) => bathrooms.add(value));
  });
  text = take(text, PATTERNS.bathPlus, (groups) => {
    bedsBetween(bedNumber(groups.a ?? groups.b), 8).forEach((value) => bathrooms.add(value));
  });
  text = take(text, PATTERNS.bath, (groups) => {
    bathrooms.add(bedValue(bedNumber(groups.a)));
  });
  text = take(text, PATTERNS.bedRange, (groups) => {
    bedsBetween(bedNumber(groups.a), bedNumber(groups.b)).forEach((value) => bedrooms.add(value));
  });
  text = take(text, PATTERNS.bedPlus, (groups) => {
    bedsBetween(bedNumber(groups.a ?? groups.b), 8).forEach((value) => bedrooms.add(value));
  });
  text = take(text, PATTERNS.bed, (groups) => {
    bedrooms.add(bedValue(bedNumber(groups.a)));
  });
  text = take(text, PATTERNS.studio, () => {
    bedrooms.add("0");
  });

  const prices = takePrices(text);
  text = prices.text;

  // Market before purpose: "re sale" must not leave "sale" to be read as Buy.
  const market = takePhrases(text, vocabulary.markets);
  const status = takePhrases(market.text, vocabulary.statuses);
  const rentPeriod = takePhrases(status.text, vocabulary.rentPeriods);
  const exactPurpose = takePhrases(rentPeriod.text, vocabulary.purposes);
  // A misspelt purpose word ("rentel", "purchse"), matched like a misspelt type.
  const purpose = exactPurpose.value ? exactPurpose : takeNamed(exactPurpose.text, vocabulary.purposes.filter(({ phrase }) => !phrase.includes(" ")));
  const furnishing = takePhrases(purpose.text, vocabulary.furnishings || []);
  const segment = takePhrases(furnishing.text, vocabulary.segments);
  const type = takeType(segment.text, vocabulary);
  const amenities = takeAmenities(type.text, vocabulary);
  let rest = amenities.text;
  for (const { phrase } of vocabulary.unoffered || []) {
    rest = rest.replace(new RegExp(`${B}${phrasePattern(phrase)}${E}`, "gu"), (match) => {
      keywordParts.push(match.trim());
      return ` ${BREAK} `;
    });
  }

  const words = segmentsOf(rest);
  const alone = words.flat().every((token) => STOP_WORDS.has(token) || !/[\p{L}\p{N}]/u.test(token));
  const segments = words
    .map((tokens) => tokens.filter((token, index) => (!STOP_WORDS.has(token) || isPlaceWord(tokens, index, alone)) && /[\p{L}\p{N}]/u.test(token)))
    .filter((tokens) => tokens.length);

  return {
    purpose: purpose.value,
    propertyType: type.value,
    propertySegment: segment.value,
    amenities: amenities.values,
    bedrooms: [...bedrooms].sort((a, b) => parseInt(a, 10) - parseInt(b, 10)),
    bathrooms: [...bathrooms].sort((a, b) => parseInt(a, 10) - parseInt(b, 10)),
    furnishing: furnishing.value,
    developer,
    areaMin: area.min,
    areaMax: area.max,
    priceMin: prices.priceMin,
    priceMax: prices.priceMax,
    priceCurrency: prices.priceCurrency,
    completionStatus: status.value,
    market: market.value,
    rentPeriod: rentPeriod.value,
    segments,
    keywordParts,
  };
}
