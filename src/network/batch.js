// The batching of block reads: the readers of one collection in the same
// microtask become one union of zones, cut into `/blocks` requests of at
// most `maxZones`, run `maxParallel` at a time. A reader resolves with the
// requests that carried its zones, merged, as soon as its own zones are in.

import { MAX_READ_LOCATIONS } from "../api/limits.js";
import { checkRead, canceledRead } from "../api/transport.js";

/**
 * @typedef {{ answers: import("../api/blocks.js").Answer[], empty: string[], unresolved: string[] }} Outcome
 *   what one or several requests said of their zones
 */

/** Each answer and zone once, whatever the number of requests that carried it. */
export function mergeOutcomes(outcomes) {
  const answers = new Set();
  const empty = new Set();
  const unresolved = new Set();
  for (const outcome of outcomes) {
    if (!outcome) continue;
    for (const answer of outcome.answers) answers.add(answer);
    for (const zone of outcome.empty) empty.add(zone);
    for (const zone of outcome.unresolved) unresolved.add(zone);
  }
  return { answers: [...answers], empty: [...empty], unresolved: [...unresolved] };
}

function chunkArray(arr, chunkSize) {
  const out = [];
  for (let i = 0; i < arr.length; i += chunkSize) {
    out.push(arr.slice(i, i + chunkSize));
  }
  return out;
}

export class BlockBatch {
  /**
   * @param {{
   *   maxZones?: number,
   *   maxParallel?: number,
   *   request: (collection: string, zones: string[], fresh: boolean, signal: AbortSignal) => Promise<Outcome>,
   * }} options
   */
  constructor({ maxZones = 128, maxParallel = 64, request }) {
    this.maxZones = Math.min(MAX_READ_LOCATIONS, Math.max(1, Math.floor(maxZones)));
    this.maxParallel = Math.max(1, Math.floor(maxParallel));
    this.request = request;

    /** @type {Map<string, { union: Set<string>, waiters: WaiterEntry[], fresh: boolean }>} */
    this._pending = new Map();
    this._flushScheduled = false;
  }

  /**
   * @param {string} collection
   * @param {string[]} locations
   * @param {boolean} [fresh] one fresh reader makes the whole union fresh:
   *   it is read once, and a fresher answer is never wrong for the readers
   *   that did not ask for it.
   * @param {AbortSignal} [signal]
   * @returns {Promise<Outcome>}
   */
  submit(collection, locations, fresh = false, signal) {
    try {
      checkRead(signal);
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      let slot = this._pending.get(collection);
      if (!slot) {
        slot = { union: new Set(), waiters: [], fresh: false };
        this._pending.set(collection, slot);
      }
      if (fresh) slot.fresh = true;
      for (const location of locations) slot.union.add(location);

      const waiter = {
        // What `request` returned for the chunks of this waiter's zones.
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
   * @param {{ union: Set<string>, waiters: WaiterEntry[], fresh?: boolean }} bucket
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
          else waiter.resolve(mergeOutcomes(waiter.chunks));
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
      const chunks = chunkArray(unionList, this.maxZones);
      bucket.active = new Set();
      for (let i = 0; i < chunks.length; i += this.maxParallel) {
        const wave = chunks.slice(i, i + this.maxParallel);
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
              fetched = await this.request(
                collection,
                locations,
                bucket.fresh === true,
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
