/**
 * Text helpers for the smart search reader (docs/plans/2026-12-03-smart-search.md).
 */

/** The longest query read, as `keyword` already caps it. */
export const MAX_QUERY_LENGTH = 120;

/** Separates the parts of the text a removed match used to join, so "dubai, 3 bed, marina" never reads as "dubai marina". */
export const BREAK = "\u0000";

/**
 * Lowercase, Unicode-normalised text with any letters (Arabic, Cyrillic…) kept. Punctuation
 * becomes a space, except what amounts and ranges need (`. , - + $ € £`). A hyphen between
 * letters is a space ("off-plan" reads as "off plan").
 */
export function normalizeText(value) {
  return String(value ?? "")
    .slice(0, MAX_QUERY_LENGTH)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[’'`]/g, "")
    .replace(/[–—]/g, "-")
    .replace(/(\p{L})-(?=\p{L})/gu, "$1 ")
    // "3-bed", "4-door": a number joined to a word is the number and the word.
    .replace(/(\p{N})-(?=\p{L})/gu, "$1 ")
    // "3bedvilla", "2brapartment": a bedroom count glued to the next word ("3 beds" stays whole).
    .replace(/(\p{N}\s*)(bedrooms|bedroom|beds|bed|bhk|br)(\p{L}+)/gu, (match, number, word, rest) =>
      /^(?:bedrooms?|bedroomed|beds?|brs?|bhk)$/.test(word + rest) ? match : `${number}${word} ${rest}`)
    .replace(/[^\p{L}\p{M}\p{N}.,\-+$€£\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A place or type name as the reader compares it: normalised, with hyphens as spaces. */
export function comparable(value) {
  return normalizeText(String(value ?? "").replace(/-/g, " "));
}

/** Words between BREAKs, as arrays of tokens, with empty runs dropped. */
export function segmentsOf(text) {
  return text
    .split(BREAK)
    .map((part) => part.split(/[\s,]+/).filter(Boolean))
    .filter((tokens) => tokens.length);
}

/** Edit distance with swaps counted as one edit ("vlila" → "villa" is 1). */
export function editDistance(a, b) {
  if (a === b) return 0;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d = Array.from({ length: rows }, (_, i) => [i, ...new Array(cols - 1).fill(0)]);
  for (let j = 1; j < cols; j += 1) d[0][j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** Typos allowed for a word: none under 4 letters, 1 up to 7, 2 from 8. */
export function typoAllowance(word) {
  if (word.length < 4) return 0;
  return word.length < 8 ? 1 : 2;
}

const COMPACT_UNITS = [
  [1e9, "B"],
  [1e6, "M"],
  [1e3, "K"],
];

/** "5M", "850K", "1.5B" — the same short form the price pill shows. */
export function compactAmount(value) {
  const number = Number(value);
  for (const [size, suffix] of COMPACT_UNITS) {
    if (number >= size) {
      const scaled = number / size;
      return `${+scaled.toFixed(scaled % 1 ? 1 : 0)}${suffix}`;
    }
  }
  return number.toLocaleString("en-US");
}
