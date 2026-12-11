// The children of zones, as Zones and Records, kept in the session cache.

import { zoneKey } from "../tree/alphabet.js";
import { abelianTotal } from "../tree/abelian.js";
import { blocksToElements } from "../wire/block.js";
import { debugEnabled, debugLog, signed } from "../utilities/debug.js";
import { checkRead } from "../utilities/sharedRead.js";
import { zonesWithRows } from "./helpers.js";

/**
 * The children of zones, as Zones and Records. Zones not in the cache are
 * read as blocks (readBlocks, which merges concurrent callers into shared
 * batches), then kept in the LRU cache. Returns a map zone → children.
 *
 * @param {string} collection
 * @param {string[]} locations
 * @param {{
 *   refresh?: boolean,
 *   force?: boolean,
 *   navigation?: ReadNavigation,
 *   metrics?: "f32" | "f64",
 *   signal?: AbortSignal,
 * }} [options] - `metrics` overrides the session's IXB2 metric width (f32 by
 *   default; see wire/block.js).
 * @returns {Promise<Map<string, Array<import("../tree/record.js").Record | import("../tree/zone.js").Zone>>>}
 */
export async function readZones(collection, locations, options = {}) {
  checkRead(options.signal);
  if (!Array.isArray(locations) || locations.length === 0) {
    return new Map();
  }

  const refresh = options.refresh === true;
  // Re-read without deleting the cache entry first (so zone deltas are real).
  const force = options.force === true;
  const uniqInput = [...new Set(locations.map((s) => String(s)))];
  /** @type {Map<string, any[]>} */
  const result = new Map();

  const missingForFetch = [];
  const cachedHits = [];
  const ttlHits = [];
  const now = Date.now();

  for (const location of uniqInput) {
    if (!location) {
      result.set(location, []);
      continue;
    }
    // Include ROOT `@` — Aggregate drills from `@` and child locations do
    // not start with `@` (handled in distributeElementsByParent).
    const cacheKey = zoneKey(collection, location);
    const cached = this._touchCacheEntry(cacheKey);
    if (cached === undefined) {
      missingForFetch.push(location);
    } else if (refresh && (force || !this._refreshWithinTtl(cacheKey, now))) {
      missingForFetch.push(location);
    } else {
      if (refresh) ttlHits.push(location);
      else cachedHits.push(location);
      result.set(location, Array.isArray(cached) ? cached : []);
    }
  }

  if (cachedHits.length) this._metrics.onCacheHit(cachedHits.length);
  if (ttlHits.length) {
    this._metrics.onCacheHit(ttlHits.length, { ttl: true });
  }

  if (missingForFetch.length === 0) {
    // Cache hits are counted in metrics — do not log or push per call. A pan
    // over warm zones is nothing but this branch, and pushing a snapshot
    // here re-rendered the side panel on every cached read.
    return result;
  }

  // The raw read joins the waves already on the wire for these zones and
  // merges concurrent callers; the elements are built here, for the cache.
  let chunk = null;
  let failure = null;
  try {
    chunk = await this.readBlocks(collection, missingForFetch, options);
  } catch (error) {
    failure = error;
  }
  checkRead(options.signal);
  if (chunk) this._storeElements(collection, missingForFetch, chunk, refresh);
  // A wave that joined someone else's failure must not mask the zones the
  // other waves did resolve; only a read that produced nothing at all fails.
  if (failure && !this._anyCached(collection, missingForFetch)) throw failure;

  return cachedZones.call(this, collection, result, uniqInput);
}

/**
 * The cached children of every zone asked, or an IncompleteReadError.
 * @param {string} collection
 * @param {Map<string, any[]>} out the zones already answered, completed here
 * @param {string[]} zones
 */
function cachedZones(collection, out, zones) {
  for (const location of zones) {
    if (out.has(location)) continue;
    const cached = location ? this._touchCacheEntry(zoneKey(collection, location)) : null;
    if (!Array.isArray(cached)) {
      const error = new Error(`Read unavailable for ${collection}/${location}`);
      error.name = "IncompleteReadError";
      error.collection = collection;
      error.location = location;
      throw error;
    }
    out.set(location, cached);
  }
  return out;
}

/**
 * Element reads (readZones): the cache takes the zones of
 * `zones` that the answers settled, as Zones and Records (wire/block.js
 * blocksToElements). A zone with rows takes its children, an empty one [],
 * an unresolved one nothing. The elements of an answer are built once,
 * whatever the number of callers that share it.
 * @param {string} collection
 * @param {string[]} zones
 * @param {import("./blocks.js").RawChunk} chunk
 * @param {boolean} refresh
 */
export function _storeElements(collection, zones, chunk, refresh) {
  const wanted = new Set(zones);
  for (const response of chunk.responses) {
    let byParent = this._elements.get(response);
    if (!byParent) {
      const elements = blocksToElements(collection, response.blocks);
      byParent = distributeElementsByParent(response.asked ?? zones, elements);
      this._elements.set(response, byParent);
    }
    for (const zone of zonesWithRows(response.blocks)) {
      if (!wanted.has(zone)) continue;
      this._storeZone(collection, zone, byParent.get(zone) ?? [], refresh);
      wanted.delete(zone);
    }
  }
  for (const zone of chunk.empty) {
    if (wanted.has(zone)) this._storeZone(collection, zone, [], refresh);
  }
}

/** Caches one zone's children; on a refresh, counts how much its mass moved. */
export function _storeZone(collection, location, bucket, refresh) {
  const cacheKey = zoneKey(collection, location);
  const before = this._cache.get(cacheKey);
  // Skip "was: 0" noise from cold fills / prior invalidate — only report a
  // real move when we had a previous cached answer.
  if (refresh && before !== undefined) {
    const was = abelianTotal(before).count;
    const now = abelianTotal(bucket).count;
    if (now !== was) {
      this._metrics.onZoneDelta(location, now - was);
      if (debugEnabled("refresh")) {
        debugLog("refresh", "zone moved", { location, was, now, delta: signed(now - was) });
      }
    }
  }
  this._putCacheChildren(cacheKey, bucket);
}

/**
 * Splits a merged /blocks answer into per-parent buckets using longest-prefix match.
 * Skip falsy parents (e.g. avoid assigning everything under "").
 *
 * Root (`@`) is special: child hashes are bare prefixes (`7`, `a`, …) and do
 * **not** start with `@`. Always match non-root parents first (longest prefix),
 * then fall back to `@` for anything still unclaimed.
 */
function distributeElementsByParent(parentLocations, elements) {
  const uniq = [...new Set(parentLocations)].filter(Boolean);
  const nonRoot = uniq.filter((p) => p !== "@").sort((a, b) => b.length - a.length);
  const hasRoot = uniq.includes("@");
  /** @type {Map<string, Array<import("../tree/record.js").Record | import("../tree/zone.js").Zone>>} */
  const map = new Map();
  for (let i = 0; i < uniq.length; i++) {
    map.set(uniq[i], []);
  }

  for (let e = 0; e < elements.length; e++) {
    const el = elements[e];
    const h = el.hash();
    if (!h || h === "@") continue;

    let assigned = false;
    for (let p = 0; p < nonRoot.length; p++) {
      const parent = nonRoot[p];
      if (h.length > parent.length && h.startsWith(parent)) {
        map.get(parent).push(el);
        assigned = true;
        break;
      }
    }
    if (!assigned && hasRoot) {
      map.get("@").push(el);
    }
  }

  return map;
}
