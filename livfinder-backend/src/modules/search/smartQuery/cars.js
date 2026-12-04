import { ASSET_CONFIGS, buildAssetVocabulary, findAssetModels, loadAssetVocabulary, modelMatches, parseAssetQuery, understandAssetQuery } from "./assets.js";

/**
 * Cars' reader: the asset reader (assets.js) with cars' config, under the names cars' code and
 * tests use. Cars was the first marketplace done; the others share the same reader since
 * 2026-12-03.
 */

export { modelMatches };

/** `makes`, `bodyTypes`, `sellers` and `options` (colours, fuel, gearbox) as cars' option lists. Pure. */
export function buildCarVocabulary({ makes = [], bodyTypes = [], sellers = [], options = {} } = {}) {
  return buildAssetVocabulary("cars", { brands: makes, types: bodyTypes, sellers, options });
}

export function parseCarQuery(input, vocabulary) {
  const parsed = parseAssetQuery(input, vocabulary);
  return { ...parsed, make: parsed.brand, bodyType: parsed.type, mileageMin: parsed.measures.mileage?.min ?? null, mileageMax: parsed.measures.mileage?.max ?? null };
}

export function understandCarQuery(text, { findModels = null, ...options } = {}) {
  return understandAssetQuery(text, { ...options, findModels: findModels && ((phrase, { brand }) => findModels(phrase, { make: brand })) });
}

export const loadCarVocabulary = () => loadAssetVocabulary("cars");
export const findCarModels = (phrase, { make = null } = {}) => findAssetModels("cars", phrase, { brand: make });
export const CAR_CONFIG = ASSET_CONFIGS.cars;
