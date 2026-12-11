import { MAX_READ_LOCATIONS } from "../api/wire.js";
import { checkRead, canceledRead } from "../utilities/sharedRead.js";
import { mergeRawChunks } from "./helpers.js";

/**
 * Coalesces concurrent block reads per collection inside one microtask,
 * merges their zones into minimal /blocks requests, splits oversized unions
 * into chunks, and runs chunks in bounded parallel waves. A reader resolves
 * with the chunks that carried its zones, merged.
 */

function chunkArray(arr, chunkSize) {
  const out = [];
  for (let i = 0; i < arr.length; i += chunkSize) {
    out.push(arr.slice(i, i + chunkSize));
  }
  return out;
}

export class BlockPool {
  /**
   * @param {{
   *   maxChunkSize?: number,
   *   maxParallelChunks?: number,
   *   fetchChunk: (collection: string, locations: string[], refresh: boolean, signal: AbortSignal) =>
   *     Promise<import("./blocks.js").RawChunk>,
   * }} options
   */
  constructor(options = {}) {
    const maxChunk = Number(options.maxChunkSize) > 0 ? Math.floor(options.maxChunkSize) : 128;
    const maxParallel =
      Number(options.maxParallelChunks) > 0 ? Math.floor(options.maxParallelChunks) : 64;

    this.maxChunkSize = Math.min(MAX_READ_LOCATIONS, Math.max(1, maxChunk));
    this.maxParallelChunks = Math.max(1, maxParallel);
    this.fetchChunk = options.fetchChunk;
    if (typeof this.fetchChunk !== "function") throw new Error("BlockPool requires fetchChunk");

    /** @type {Map<string, { union: Set<string>, waiters: WaiterEntry[], refresh: boolean }>} */
    this._pending = new Map();
    this._flushScheduled = false;
  }

  /**
   * @param {string} collection
   * @param {string[]} locations
   * @param {boolean} [refresh] one refreshing caller upgrades the whole wave:
   *   the union is fetched once, and a fresher answer is never wrong for the
   *   callers that did not ask for it.
   * @param {AbortSignal} [signal]
   * @returns {Promise<import("./blocks.js").RawChunk>}
   */
  submit(collection, locations, refresh = false, signal) {
    try {
      checkRead(signal);
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      let slot = this._pending.get(collection);
      if (!slot) {
        slot = { union: new Set(), waiters: [], refresh: false };
        this._pending.set(collection, slot);
      }
      if (refresh) slot.refresh = true;
      for (const location of locations) slot.union.add(location);

      const waiter = {
        // What `fetchChunk` returned for the chunks of this waiter's zones.
        chunks: [],
        remaining: new Set(locations),
        settled: false,
        resolve,
        reject,
      };
      const abort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        waiter.cleanup();
        reject(canceledRead(signal));
        for (const chunk of slot.active || []) {
          if (
            !slot.waiters.some(
              (w) => !w.settled && chunk.locations.some((loc) => w.remaining.has(loc)),
            )
          )
            chunk.controller.abort();
        }
      };
      waiter.cleanup = () => signal?.removeEventListener("abort", abort);
      slot.waiters.push(waiter);
      signal?.addEventListener("abort", abort, { once: true });

      this._scheduleFlush();
    });
  }

  _scheduleFlush() {
    if (this._flushScheduled) return;
    this._flushScheduled = true;
    queueMicrotask(() => {
      void this._flushAll();
    });
  }

  async _flushAll() {
    const snapshot = new Map(this._pending);
    this._pending.clear();
    this._flushScheduled = false;

    if (snapshot.size === 0) {
      if (this._pending.size > 0) {
        this._scheduleFlush();
      }
      return;
    }

    try {
      await Promise.all(
        [...snapshot.entries()].map(([collection, bucket]) =>
          this._flushCollection(collection, bucket),
        ),
      );
    } finally {
      if (this._pending.size > 0) {
        this._scheduleFlush();
      }
    }
  }

  /**
   * @param {string} collection
   * @param {{ union: Set<string>, waiters: WaiterEntry[], refresh?: boolean }} bucket
   */
  async _flushCollection(collection, bucket) {
    try {
      const unionList = [...bucket.union];
      unionList.sort();

      const dependents = new Map();
      const finish = (waiter, error, failed = false) => {
        if (waiter.settled || (!failed && waiter.remaining.size)) return;
        waiter.settled = true;
        waiter.cleanup();
        try {
          if (failed) waiter.reject(error);
          else waiter.resolve(mergeRawChunks(waiter.chunks));
        } catch (err) {
          waiter.reject(err);
        }
      };
      for (const waiter of bucket.waiters) {
        finish(waiter);
        for (const location of waiter.remaining) {
          if (!dependents.has(location)) dependents.set(location, []);
          dependents.get(location).push(waiter);
        }
      }
      const chunks = chunkArray(unionList, this.maxChunkSize);
      bucket.active = new Set();
      for (let i = 0; i < chunks.length; i += this.maxParallelChunks) {
        const wave = chunks.slice(i, i + this.maxParallelChunks);
        await Promise.all(
          wave.map(async (pendingLocations) => {
            const locations = pendingLocations.filter((loc) =>
              (dependents.get(loc) || []).some((w) => !w.settled),
            );
            if (!locations.length) return;
            const chunk = { locations, controller: new AbortController() };
            bucket.active.add(chunk);
            let error,
              failed = false,
              fetched;
            try {
              fetched = await this.fetchChunk(
                collection,
                locations,
                bucket.refresh === true,
                chunk.controller.signal,
              );
            } catch (err) {
              error = err;
              failed = true;
            }
            bucket.active.delete(chunk);
            // Complete each caller as soon as its own locations are ready.
            // A failed unrelated chunk must not reject an already useful read.
            for (const location of locations) {
              for (const waiter of dependents.get(location) || []) {
                if (fetched !== undefined && !waiter.chunks.includes(fetched))
                  waiter.chunks.push(fetched);
                waiter.remaining.delete(location);
                finish(waiter, error, failed);
              }
            }
          }),
        );
      }
    } catch (err) {
      for (const waiter of bucket.waiters) {
        waiter.cleanup();
        if (!waiter.settled) {
          waiter.settled = true;
          waiter.reject(err);
        }
      }
    }
  }
}

/** @typedef {{ chunks: unknown[], remaining: Set<string>, settled: boolean, resolve: Function, reject: Function, cleanup: Function }} WaiterEntry */
