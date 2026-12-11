import { checkRead, canceledRead } from "../api/transport.js";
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
