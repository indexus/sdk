// The children of zones as the IXB2 answers themselves: the one read path.
// The network follows redirects, remembers owners and merges concurrent
// callers. A block reader (the heat worker) keeps the blocks; readZones turns
// them into Zones and Records for `_cache`.

import { zoneKey } from "../tree/alphabet.js";
import { checkRead } from "../api/transport.js";
import { SharedRead } from "./scheduler.js";
import { normalizeNavigation, normalizeMetrics, zonesWithRows, mergeRawChunks } from "./helpers.js";

/**
 * One `/blocks` answer.
 * @typedef {{
 *   buffer: ArrayBuffer,
 *   blocks: import("../wire/block.js").RowsBlock[],
 *   redirects: import("../wire/block.js").Redirect[],
 * }} RawAnswer
 * @typedef {{ responses: RawAnswer[], empty: string[] }} RawChunk
 *   `empty`: zones a node answered without rows
 */

/**
 * A zone comes back in one of three states: rows in a block of `responses`
 * (`block.parent`, "" for the root), `empty` (a node answered without rows),
 * or `unresolved` (no peer could be asked, or its read failed: ask again
 * later). An answer is a whole response, so it can carry zones of other
 * callers merged in the same batch; two callers of one zone share the same
 * `buffer`, and transferring it detaches it for both.
 *
 * @param {string} collection
 * @param {string[]} locations
 * @param {{
 *   refresh?: boolean,
 *   navigation?: ReadNavigation,
 *   metrics?: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 * }} [options] `metrics`: "f32", "f64", or with the columns to send, "f32;0,13,14"
 * @returns {Promise<{ responses: RawAnswer[], empty: string[], unresolved: string[] }>}
 */
export async function readBlocks(collection, locations, options = {}) {
  checkRead(options.signal);
  const wanted = Array.isArray(locations)
    ? [...new Set(locations.map((location) => String(location)))].filter(Boolean)
    : [];
  if (wanted.length === 0) {
    return { responses: [], empty: [], unresolved: [] };
  }

  const refresh = options.refresh === true;
  const navigation = normalizeNavigation(options.navigation ?? this._readNavigation);
  const metrics = normalizeMetrics(options.metrics ?? this._readMetrics);

  // reads of other columns are other answers: they never join one another
  const inflightKey = `${navigation};${collection};${metrics}`;
  const joined = new Set();
  const toFetch = [];
  for (const location of wanted) {
    const inflight = this._inflight.get(zoneKey(inflightKey, location));
    if (inflight && !inflight.read.controller.signal.aborted && (inflight.refresh || !refresh)) {
      joined.add(inflight.read);
      this._metrics.onCoalescedJoin(1);
    } else {
      toFetch.push(location);
    }
  }

  if (toFetch.length > 0) {
    const overridesSession = navigation !== this._readNavigation || metrics !== this._readMetrics;
    const wave = new SharedRead(
      (signal) => this._runWave(collection, toFetch, refresh, { signal, navigation, overridesSession, metrics }),
      options.timeoutMs ?? 15000,
    );
    this._trackInflight(inflightKey, toFetch, wave, refresh);
    joined.add(wave);
  }

  const settled = await Promise.allSettled([...joined].map((read) => read.join(options.signal)));
  checkRead(options.signal);
  const chunks = settled
    .filter((outcome) => outcome.status === "fulfilled")
    .map((outcome) => outcome.value);
  const failure = settled.find((outcome) => outcome.status === "rejected");
  // One failed wave does not hide what the others brought.
  if (failure && chunks.length === 0) throw failure.reason;

  const { responses, empty } = mergeRawChunks(chunks);
  const asked = new Set(wanted);
  const resolved = new Set(empty);
  for (const response of responses) {
    for (const zone of zonesWithRows(response.blocks)) resolved.add(zone);
  }
  return {
    responses,
    empty: empty.filter((location) => asked.has(location)),
    unresolved: wanted.filter((location) => !resolved.has(location)),
  };
}
