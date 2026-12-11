// The concurrency of the network, three mechanisms that do different things:
// Scheduler, a bound on the peer calls in flight; SharedRead, one operation
// several callers wait on; mapBounded, one caller's bounded fan-out. The
// batching of block reads (reads.js) merges callers into fewer calls and
// runs them here.

import { checkRead, canceledRead } from "../api/transport.js";

const now = () => globalThis.performance?.now?.() ?? Date.now();

/**
 * At most `limit` peer calls at once, the others queued in arrival order. A
 * queued call whose signal aborts leaves the queue. Every call is reported to
 * `observe` when it starts and when it ends, for the activity of the session
 * and its read stats.
 */
export class Scheduler {
  /**
   * @param {number} limit
   * @param {(phase: "start" | "end", peer: object | null, event: object) => void} [observe]
   */
  constructor(limit, observe = () => {}) {
    this.limit = Math.max(1, Math.floor(Number(limit) || 1));
    this.observe = observe;
    this.active = 0;
    this.queue = [];
  }

  /**
   * @template T
   * @param {import("../wire/peers.js").Peer | null} peer
   * @param {string} method the route's SDK name (readBlocks, readRecords...)
   * @param {() => Promise<T>} call
   * @param {object} [event] what the call reads: collection, zones, mode
   * @param {AbortSignal} [signal]
   * @returns {Promise<T>}
   */
  run(peer, method, call, event = {}, signal) {
    try {
      checkRead(signal);
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      const entry = () => {
        signal?.removeEventListener("abort", leave);
        this.active++;
        this._observed(peer, method, call, event)
          .then(resolve, reject)
          .finally(() => {
            this.active--;
            this.queue.shift()?.();
          });
      };
      const leave = () => {
        const index = this.queue.indexOf(entry);
        if (index < 0) return;
        this.queue.splice(index, 1);
        reject(canceledRead(signal));
      };
      if (this.active < this.limit) return entry();
      this.queue.push(entry);
      signal?.addEventListener("abort", leave, { once: true });
    });
  }

  async _observed(peer, method, call, event) {
    const started = now();
    this.observe("start", peer, { method, ...event });
    try {
      const result = await call();
      // A bootstrap host is only a peer once it answered.
      const answered = peer ?? (typeof result?.hash === "function" ? result : null);
      this.observe("end", answered, {
        method,
        ok: true,
        ms: now() - started,
        redirects: Array.isArray(result?.redirects) ? result.redirects.length : undefined,
        bytes: result?.bytes,
        wireBytes: result?.wireBytes,
        rows: result?.rows,
        ...event,
      });
      return result;
    } catch (error) {
      this.observe("end", peer, { method, ok: false, ms: now() - started, ...event });
      throw error;
    }
  }

  /** @returns {{ active: number, queued: number }} */
  status() {
    return { active: this.active, queued: this.queue.length };
  }
}

// One operation, independent consumers. Aborting a consumer only closes the
// transport when no remaining consumer needs it. The deadline includes queueing.
export class SharedRead {
  constructor(operation, timeoutMs = 15000) {
    this.controller = new AbortController();
    this.users = 0;
    this.done = false;
    timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000;
    const timer = setTimeout(
      () =>
        this.controller.abort(
          Object.assign(new Error("Read deadline exceeded"), {
            name: "TimeoutError",
            code: "ETIMEDOUT",
          }),
        ),
      timeoutMs,
    );
    this.promise = Promise.resolve().then(() => {
      checkRead(this.controller.signal);
      return operation(this.controller.signal);
    });
    const finish = () => {
      this.done = true;
      clearTimeout(timer);
    };
    this.promise.then(finish, finish);
    this.controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  }

  join(signal) {
    this.users++;
    return new Promise((resolve, reject) => {
      let finished = false;
      const release = (error, value, failed) => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener("abort", abort);
        this.controller.signal.removeEventListener("abort", operationAborted);
        this.users--;
        if (!this.users && !this.done) this.controller.abort();
        if (failed) reject(error);
        else resolve(value);
      };
      const abort = () => release(canceledRead(signal), undefined, true);
      const operationAborted = () => release(canceledRead(this.controller.signal), undefined, true);
      signal?.addEventListener("abort", abort, { once: true });
      this.controller.signal.addEventListener("abort", operationAborted, { once: true });
      this.promise.then(
        (value) => release(null, value, false),
        (error) => release(error, undefined, true),
      );
      if (signal?.aborted) abort();
      else if (this.controller.signal.aborted) operationAborted();
    });
  }
}

/**
 * `iteratorFn` over `array`, at most `poolLimit` at a time, results in input
 * order. The first failure stops dispatch; calls already started drain
 * before it is thrown.
 */
export async function mapBounded(poolLimit, array, iteratorFn, { signal, onError } = {}) {
  if (!Array.isArray(array) || array.length === 0) return [];
  const limit = Math.max(1, Math.floor(Number(poolLimit) || 1));
  const results = new Array(array.length);
  let next = 0;
  let failed = false;
  let failure;
  async function worker() {
    while (!failed && next < array.length) {
      const index = next++;
      try {
        signal?.throwIfAborted();
        results[index] = await iteratorFn(array[index], index);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
          // Release dependency waiters immediately, then drain active callbacks.
          try {
            onError?.(error);
          } catch {
            /* Keep the original failure. */
          }
        }
      }
    }
  }
  // Drain started callbacks before releasing shared traversal buffers. A
  // rejected Promise.race used to leave callbacks mutating recycled arrays.
  await Promise.all(Array.from({ length: Math.min(limit, array.length) }, worker));
  if (failed) throw failure;
  return results;
}
