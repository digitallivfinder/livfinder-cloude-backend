import { execute, query } from "../../db/query.js";
import { heldListingsCondition } from "../accounts/entitlement.js";
import { resolveCategory } from "../../utils/categories.js";
import { listPublicAgents, listPublicOrganizations } from "../organizations/organizations.repository.js";
import { listCountries, resolveLocation, searchLocations } from "../locations/locations.repository.js";
import { findLocations, findProjects } from "./searchIndex/index.js";
import { understandQuery } from "./smartQuery/understandQuery.js";
import { loadVocabulary } from "./smartQuery/vocabulary.js";
import { ASSET_CONFIGS, assetSignal, findAssetModels, loadAssetVocabulary, modelMatches, ownWords, understandAssetQuery } from "./smartQuery/assets.js";
import { parseQuery } from "./smartQuery/parseQuery.js";
import { comparable, normalizeText } from "./smartQuery/text.js";

/**
 * The smart search box's dropdown (docs/plans/2026-12-03-smart-search.md, phase 3): what the
 * sentence says as filters, and what else it may mean — places, property types, projects,
 * companies and agents. Real estate since phase 3, Cars since phase 6; each category is one entry
 * in READERS below.
 */

const rootOf = (category) => resolveCategory(category).rootId;
/** Stocked places fetched for the dropdown: the index counts every marketplace, so more than are shown. */
const STOCKED_CANDIDATES = 20;
const GROUP_LIMITS = { locations: 6, propertyTypes: 3, projects: 3, companies: 3, agents: 3, models: 4, types: 3 };

const MARKETS_TTL_MS = 10 * 60 * 1000;
let marketsCache = { at: 0, promise: null };

/** Country slugs the site holds listings in, kept for 10 minutes: see plausiblePlace. */
function sellingCountries() {
  if (marketsCache.promise && Date.now() - marketsCache.at < MARKETS_TTL_MS) return marketsCache.promise;
  const promise = listCountries({ onlyWithListings: true }).then((rows) => new Set(rows.map((row) => row.slug)));
  marketsCache = { at: Date.now(), promise };
  promise.catch(() => {
    if (marketsCache.promise === promise) marketsCache = { at: 0, promise: null };
  });
  return promise;
}

/** Where an empty box points: places with listings in the category, the visitor's country first. */
async function popularPlaces(country, category) {
  const countryRow = country ? await resolveLocation(country, { type: "country" }) : null;
  return searchLocations({
    types: ["city", "community"],
    limit: 8,
    onlyWithListings: true,
    preferCountryId: countryRow?.id || null,
    categoryRootId: rootOf(category),
  });
}

/**
 * The category's listings in each place, counted as the Where box counts them (every tier of a
 * listing's location, held sellers left out). `locations.active_listing_count` counts every
 * category at once, so "London · 17 listings" on real estate could mean 17 cars.
 */
async function categoryCounts(entities, category) {
  const ids = [...new Set(entities.map((entity) => Number(entity.locationId)).filter(Boolean))];
  if (!ids.length) return new Map();
  const held = await heldListingsCondition("ls");
  const tiers = ["country_id", "state_id", "city_id", "community_id", "sub_community_id"];
  const marks = ids.map(() => "?").join(", ");
  const union = tiers
    .map((tier) => `SELECT ls.${tier} AS location_id FROM listing_search ls WHERE ls.root_category_id = ? AND ls.${tier} IN (${marks})${held ? ` AND ${held}` : ""}`)
    .join(" UNION ALL ");
  const rows = await query(`SELECT location_id, COUNT(*) AS n FROM (${union}) tiers GROUP BY location_id`, tiers.flatMap(() => [rootOf(category), ...ids]));
  return new Map(rows.map((row) => [Number(row.location_id), Number(row.n)]));
}

/** Types the last word starts ("vil" → Villa), after the one the sentence named. */
function propertyTypeItems(understood, text, vocabulary) {
  const named = understood.propertyType ? vocabulary.types.get(understood.propertyType.value) : null;
  const items = named ? [{ value: named.value, label: named.label, segment: named.segment }] : [];
  const last = comparable(text).split(" ").pop() || "";
  if (last.length >= 2) {
    for (const type of vocabulary.types.values()) {
      if (items.length >= GROUP_LIMITS.propertyTypes) break;
      if (items.some((item) => item.value === type.value)) continue;
      if (comparable(type.label).split(" ").some((word) => word.startsWith(last))) items.push({ value: type.value, label: type.label, segment: type.segment });
    }
  }
  const place = understood.location?.label || null;
  return items.map((item) => ({ type: "propertyType", value: item.value, label: item.label, segment: item.segment || null, locationLabel: place }));
}

/** Real estate's own groups: property types, then projects (developments). */
async function realEstateGroups(result, text, vocabulary, report) {
  const words = result.remainder.trim();
  const projects = words.length >= 3 ? await findProjects(words, { limit: GROUP_LIMITS.projects, report }) : [];
  return [
    { key: "propertyTypes", items: propertyTypeItems(result.understood, text, vocabulary) },
    { key: "projects", items: projects.map((project) => ({ type: "project", ...project })) },
  ];
}

/**
 * An asset marketplace's own groups. Brands and models: the model named, else that brand with its
 * best-stocked models, else brands and models the last word starts ("lam" → Lamborghini). Types
 * (cars' body type, yachts' type, aircraft size) the same way.
 */
function assetGroupsFor(category) {
  return async (result, text, vocabulary) => {
    const { understood } = result;
    const last = comparable(text).split(" ").pop() || "";
    const brandItem = (brand) => ({ type: "brand", entity: brand, label: brand.label });
    const modelItem = (model) => ({ type: "model", entity: model, label: `${model.parent?.label ? `${model.parent.label} ` : ""}${model.label}`, listingCount: Number(model.listingCount) || 0 });
    let models = [];
    if (understood.model) models = [modelItem({ ...understood.model, parent: understood.model.parent || understood.brand })];
    else if (understood.brand) {
      const list = await findAssetModels(category, "", { brand: understood.brand });
      // Search words that fit several models ("porsche 911") offer those models first.
      const words = understood.keyword || "";
      const fitting = words ? list.filter((model) => modelMatches(words.split(" ")[0], model.label, understood.brand.label)) : [];
      const best = [...fitting, ...list.filter((model) => !fitting.includes(model)).sort((a, b) => (b.listingCount || 0) - (a.listingCount || 0))].slice(0, GROUP_LIMITS.models - 1);
      models = [brandItem(understood.brand), ...best.map((model) => modelItem({ ...model, parent: model.parent || understood.brand }))];
    } else if (last.length >= 2) {
      const brands = [...vocabulary.brands.values()].filter((brand) => comparable(brand.label).split(" ").some((word) => word.startsWith(last)));
      const found = last.length >= 3 ? (await findAssetModels(category, last)).filter((model) => modelMatches(last, model.label)) : [];
      models = [...brands.map(brandItem), ...found.map(modelItem)].slice(0, GROUP_LIMITS.models);
    }
    const types = understood.type
      ? [understood.type]
      : last.length >= 2
      ? [...vocabulary.types.values()].filter((type) => comparable(type.label).split(" ").some((word) => word.startsWith(last))).slice(0, GROUP_LIMITS.types)
      : [];
    return [
      { key: "models", items: models },
      { key: "types", items: types.map((type) => ({ type: "type", value: type.value, label: type.label })) },
    ];
  };
}

/**
 * Each marketplace the box reads: its vocabulary, its reader and the groups only it has. Places,
 * companies and agents are shared. The asset marketplaces share one reader (assets.js).
 */
const READERS = {
  "real-estate": {
    load: loadVocabulary,
    understand: (q, vocabulary, options) => understandQuery(q, { vocabulary, ...options }),
    groups: realEstateGroups,
  },
  ...Object.fromEntries(
    Object.keys(ASSET_CONFIGS).map((category) => [
      category,
      {
        load: () => loadAssetVocabulary(category),
        understand: (q, vocabulary, options) =>
          understandAssetQuery(q, { vocabulary, findModels: (phrase, more) => findAssetModels(category, phrase, more), ...options }),
        groups: assetGroupsFor(category),
        // A few letters are more likely a brand than a town ("lam" → Lamborghini, not Lam).
        ownGroupsFirst: true,
      },
    ])
  ),
};

export const SMART_SEARCH_CATEGORIES = Object.keys(READERS);

/**
 * "farafi under 300 to 500" typed on Real Estate means a car (owner, 2026-12-03; plan decision
 * D1). Each marketplace's quick test for words that only make sense there, from its own reader
 * and catalogue — no lookups: a brand, a telling type ("superyacht") or one of its nouns ("private
 * jet") for the asset marketplaces; a property type or bedrooms for real estate.
 */
const SIGNALS = {
  "real-estate": async (text) => {
    const vocabulary = await loadVocabulary();
    const parsed = parseQuery(text, vocabulary);
    const type = parsed.propertyType ? vocabulary.types.get(parsed.propertyType) : null;
    if (type) return { category: "real-estate", label: type.label, score: 2 };
    return parsed.bedrooms.length || parsed.bathrooms.length ? { category: "real-estate", label: "Property", score: 1 } : null;
  },
  ...Object.fromEntries(
    Object.keys(ASSET_CONFIGS).map((category) => [
      category,
      async (text) => {
        const signal = assetSignal(text, await loadAssetVocabulary(category));
        return signal ? { category, ...signal } : null;
      },
    ])
  ),
};

/** Whether a marketplace's reader understood words that only make sense in it. */
const OWN_WORDS = {
  "real-estate": (understood) => Boolean(understood.propertyType || understood.bedrooms?.length || understood.bathrooms?.length || understood.furnishing || understood.developer || understood.amenities?.length || understood.completionStatus || understood.market),
  ...Object.fromEntries(Object.keys(ASSET_CONFIGS).map((category) => [category, ownWords])),
};

/**
 * The other marketplaces the text seems to be about, offered when the current one understood
 * none of its own words ("lamborghini villa" on Real Estate stays a property search). A brand
 * that contains a property word ("land rover") still counts.
 */
async function elsewhereFor(text, category, understood) {
  const others = await Promise.all(
    Object.keys(SIGNALS)
      .filter((other) => other !== category)
      .map((other) => SIGNALS[other](text).catch(() => null))
  );
  // Only the surest: "airbus helicopter" is Helicopters, not also the Airbus jets.
  const best = Math.max(0, ...others.filter(Boolean).map((signal) => signal.score));
  const found = others.filter((signal) => signal && signal.score === best).map(({ category: other, label }) => ({ category: other, label }));
  if (!found.length || !OWN_WORDS[category]?.(understood)) return found;
  const typeLabel = comparable(understood.propertyType?.label || "");
  const onlyInsideBrand = category === "real-estate" && typeLabel && !understood.bedrooms?.length && !understood.bathrooms?.length
    && found.some((signal) => signal.category !== "real-estate" && comparable(signal.label).split(" ").includes(typeLabel));
  return onlyInsideBrand ? found : [];
}

/** The dropdown's groups, in display order; empty groups are left out. */
async function suggestionGroups(result, text, vocabulary, report, category) {
  const { understood, remainder, alternatives } = result;
  const words = remainder.trim();
  const [found, own, companies, agents] = await Promise.all([
    // Places with listings asked for apart: the index can rank them far below empty exact names.
    words.length >= 2
      ? Promise.all([
          findLocations(words, { limit: STOCKED_CANDIDATES, stocked: true, report }),
          findLocations(words, { limit: GROUP_LIMITS.locations, report }),
        ]).then(([stocked, any]) => [...stocked, ...any])
      : [],
    READERS[category].groups(result, text, vocabulary, report),
    words.length >= 3 ? listPublicOrganizations({ q: words, limit: GROUP_LIMITS.companies, offset: 0 }).then((page) => page.rows) : [],
    words.length >= 3 ? listPublicAgents({ q: words, limit: GROUP_LIMITS.agents, offset: 0 }).then((page) => page.rows) : [],
  ]);

  const seen = new Set();
  const typed = comparable(words);
  // The index also returns typo matches anywhere in the world ("example" → Eixample). A place with
  // nothing listed is offered only when its name starts with what was typed; places with
  // listings come first.
  const worthOffering = (place) => Number(place.listingCount) > 0 || comparable(place.label).startsWith(typed);
  const candidates = [understood.location, ...alternatives.location, ...found.filter(worthOffering)]
    .filter((place) => place && !seen.has(place.id) && seen.add(place.id));
  // Counted for this marketplace before choosing, so a place it stocks is never cut for an empty one.
  const counts = await categoryCounts(candidates, category);
  const counted = candidates.map((entity) => {
    const listingCount = counts.get(Number(entity.locationId)) || 0;
    return { type: "location", entity: { ...entity, listingCount }, listingCount };
  });
  // The place the sentence named stays first; the rest go by how much of the category they hold
  // (a stable sort, so equal counts keep the reader's and the index's order).
  const named = understood.location ? counted.slice(0, 1) : [];
  const locations = [...named, ...counted.slice(named.length).sort((a, b) => b.listingCount - a.listingCount)].slice(0, GROUP_LIMITS.locations);

  return [
    ...(READERS[category].ownGroupsFirst ? own : []),
    { key: "locations", items: locations },
    ...(READERS[category].ownGroupsFirst ? [] : own),
    // Public profile fields only: contact details stay on the profile page.
    {
      key: "companies",
      items: companies.map((company) => ({ type: "company", slug: company.slug, name: company.name, logo: company.logo || null, listingCount: company.activeListingCount ?? 0 })),
    },
    {
      key: "agents",
      items: agents.map((agent) => ({ type: "agent", slug: agent.slug, name: agent.fullName, photo: agent.photo || null, company: agent.organizationName || null })),
    },
  ].filter((group) => group.items.length);
}

/**
 * GET /v1/public/search/suggest. `purpose` is the Buy | Rent toggle; `country` the visitor's
 * country slug (ranks places, fills the empty box).
 */
export async function suggest({ q = "", purpose = null, country = null, category = "real-estate" } = {}) {
  let source = "mysql";
  const report = (answeredBy) => {
    if (answeredBy === "meilisearch") source = answeredBy;
  };
  const text = normalizeText(q);
  if (!text) {
    const popular = await popularPlaces(country, category);
    return {
      query: "",
      understood: null,
      chips: [],
      groups: popular.length ? [{ key: "popular", items: popular.map((entity) => ({ type: "location", entity, listingCount: entity.listingCount })) }] : [],
      alternatives: { location: [] },
      source,
    };
  }

  const reader = READERS[category];
  const vocabulary = await reader.load();
  const result = await reader.understand(q, vocabulary, {
    findLocations: (phrase, options) => findLocations(phrase, { ...options, report }),
    purpose,
    country,
    markets: await sellingCountries(),
  });
  const [groups, elsewhere] = await Promise.all([
    suggestionGroups(result, text, vocabulary, report, category),
    elsewhereFor(q, category, result.understood),
  ]);
  return { query: result.query, understood: result.understood, chips: result.chips, groups, alternatives: result.alternatives, elsewhere, source };
}

/** Folded for grouping: "Palm Jumeirah " and "palm jumeirah" are one query. */
function foldQuery(text) {
  return normalizeText(text).normalize("NFD").replace(/\p{M}/gu, "").slice(0, 255);
}

/**
 * POST /v1/public/search/log: one row per pressed Search, in the 0012 `search_queries` table.
 * Anonymous: no user or visitor id. The server reads the text again rather than trusting the
 * browser's copy. `via: "smart-search"` marks these rows (the purge only ever removes those).
 */
export async function logSearch({ q, source, purpose = null, country = null, resultCount = null, category = "real-estate" }) {
  const text = normalizeText(q);
  if (!text) return;
  const reader = READERS[category];
  const { understood } = await reader.understand(q, await reader.load(), { findLocations, purpose, country, markets: await sellingCountries() });
  // Entities are logged by id and name only.
  const brief = (entity) => (entity ? { id: entity.id, label: entity.label } : null);
  const filters = {
    via: "smart-search",
    category,
    source,
    country,
    understood: {
      ...understood,
      propertyType: understood.propertyType?.value ?? null,
      ...(category === "real-estate"
        ? {}
        : { brand: brief(understood.brand), model: brief(understood.model), type: understood.type?.value ?? null, make: undefined, bodyType: undefined }),
      location: brief(understood.location),
    },
    unmatched: understood.keyword,
    resultCountKnown: resultCount !== null,
  };
  await execute(
    `INSERT INTO search_queries (query_text, query_normalized, category_id, location_id, filters, result_count)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [String(q).trim().slice(0, 255), foldQuery(q), rootOf(category), understood.location?.locationId ?? null, JSON.stringify(filters), resultCount ?? 0]
  );
}

/** Smart-search log rows older than 12 months are removed (plan: Risks). */
export async function purgeOldSearchLog() {
  const result = await execute(
    `DELETE FROM search_queries
      WHERE searched_at < NOW() - INTERVAL 12 MONTH
        AND JSON_UNQUOTE(JSON_EXTRACT(filters, '$.via')) = 'smart-search'
      LIMIT 10000`
  );
  return result.affectedRows || 0;
}
