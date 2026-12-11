// The one cache of a session's reads: the IXB2 answers it received, kept as
// decoded blocks per zone in a block store (store/) under one byte budget.
// readBlocks hands the answers back; readZone builds Zones and Records from
// the same blocks when asked. A zone is cached with rows or as empty; an
// unresolved zone is never cached: it is unknown, not empty.

import { ROOT, parent, zoneKey } from "../tree/alphabet.js";
import { createBlockStore } from "../store/index.js";
import { touchLru } from "../store/lru.js";

/** @typedef {import("../api/blocks.js").Answer} Answer */
/**
 * @typedef {{ answer: Answer | null, handles: number[], at: number, count: number }} Entry
 *   `answer` null: the zone was read and is empty
 */

/** Every rows section of `answer` whose parent is `zone`. */
export function childBlocks(answer, zone) {
  return answer.blocks.filter((block) => (block.parent || ROOT) === zone);
}

const countOf = (blocks) =>
  blocks.reduce((sum, block) => block.count.reduce((s, c) => s + c, sum), 0);

export class ZoneCache {
  /**
   * @param {{ budgetBytes: number, maxZones?: number }} options
   */
  constructor({ budgetBytes, maxZones = 65536 }) {
    this.budgetBytes = budgetBytes;
    this.store = createBlockStore({ budgetBytes });
    this.maxZones = maxZones;
    /** entry key → Entry, least recently used first */
    /** @type {Map<string, Entry>} */
    this.entries = new Map();
    /** @type {Map<string, Set<string>>} zone key → its entry keys, one per metrics */
    this.zones = new Map();
    /** @type {Map<number, string>} handle → entry key */
    this.keys = new Map();
    this.nextHandle = 0;
  }

  /** The entry key of a zone read with `metrics` (width and columns). */
  static key(collection, zone, metrics) {
    return `${zoneKey(collection, zone)};${metrics}`;
  }

  static zoneOf(key) {
    return key.slice(0, key.lastIndexOf(";"));
  }

  get size() {
    return this.entries.size;
  }

  get bytes() {
    return this.store.bytes;
  }

  /**
   * The entry of a zone, which becomes the most recently used; undefined
   * when absent, or when its answer was transferred to another thread.
   * @returns {Entry | undefined}
   */
  get(key) {
    const entry = touchLru(this.entries, key);
    if (!entry || !entry.answer) return entry;
    for (const handle of entry.handles) {
      if (this.store.get(handle) !== undefined) continue;
      this.delete(key);
      return undefined;
    }
    return entry;
  }

  /** The zone's blocks, views on its answer. */
  blocks(entry) {
    return entry.handles.map((handle) => this.store.get(handle)).filter(Boolean);
  }

  /**
   * Keeps what a read said of one zone: its sections of `answer`, or empty
   * when `answer` is null. An empty answer never replaces rows: a redirect
   * loop or a thin table must not erase a zone the session holds.
   * @returns {{ before: number | null, after: number }} the zone's count before and after
   */
  put(key, answer, at) {
    const previous = this.entries.get(key);
    const before = previous ? previous.count : null;
    if (!answer && previous?.answer) {
      touchLru(this.entries, key);
      return { before, after: before };
    }
    if (previous) this.delete(key);
    const zone = ZoneCache.zoneOf(key).slice(key.indexOf("/") + 1);
    const blocks = answer ? childBlocks(answer, zone) : [];
    const handles = blocks.map((block) => {
      const handle = this.nextHandle++;
      this.store.put(handle, zone, block);
      this.keys.set(handle, key);
      return handle;
    });
    const entry = { answer, handles, at, count: countOf(blocks) };
    while (this.entries.size >= this.maxZones) this.delete(this.entries.keys().next().value);
    this.entries.set(key, entry);
    const zoneKeys = this.zones.get(ZoneCache.zoneOf(key)) ?? new Set();
    this.zones.set(ZoneCache.zoneOf(key), zoneKeys.add(key));
    for (const handle of this.store.evict()) {
      const evictedKey = this.keys.get(handle);
      if (evictedKey !== undefined) this.delete(evictedKey);
    }
    return { before, after: entry.count };
  }

  delete(key) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    const zoneKeys = this.zones.get(ZoneCache.zoneOf(key));
    zoneKeys?.delete(key);
    if (zoneKeys?.size === 0) this.zones.delete(ZoneCache.zoneOf(key));
    for (const handle of entry.handles) this.keys.delete(handle);
    this.store.drop(entry.handles);
  }

  /** Every read of `zone` (any metrics), and of every zone above it. */
  deleteZoneAndAbove(collection, zone) {
    for (let prefix = zone; prefix; prefix = parent(prefix)) {
      for (const key of [...(this.zones.get(zoneKey(collection, prefix)) ?? [])]) this.delete(key);
    }
  }

  /** Empty zones go: a table that grew may route them now. */
  deleteEmpty() {
    for (const [key, entry] of [...this.entries]) if (!entry.answer) this.delete(key);
  }

  clear() {
    this.entries.clear();
    this.zones.clear();
    this.keys.clear();
    this.store.clear();
  }
}
