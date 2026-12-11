// Read options, activity and counters.

/**
 * Shared Nearby/Aggregate read configuration.
 * @returns {{ navigation: ReadNavigation }}
 */
export function readOptions() {
  return { navigation: this._readNavigation };
}

export function setActivityHandler(handler) {
  this._onActivity = typeof handler === "function" ? handler : null;
}

export function setPeersHandler(handler) {
  this._onPeers = typeof handler === "function" ? handler : null;
}

export function setMetricsHandler(handler) {
  this._onMetrics = typeof handler === "function" ? handler : null;
}

/** @returns {object} */
export function readMetrics() {
  return this._metrics.snapshot({
    cacheSize: this._cache.size,
    cacheCapacity: this._cacheSize,
    inflightZones: this._inflight.size,
    navigation: this._readNavigation,
    refreshTtlMs: this._refreshTtlMs,
  });
}

/** Push a metrics snapshot to the Aggregate side panel. */
export function _emitMetrics() {
  if (typeof this._onMetrics !== "function") return;
  try {
    this._onMetrics(this.readMetrics());
  } catch {
    /* ignore */
  }
}
