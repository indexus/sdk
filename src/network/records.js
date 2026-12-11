// Records: read under a zone, read from one peer's disk, and the cached
// inventory of a zone that walks and Local read.

import { WIDTH, zoneKey, zoneKeyID } from "../tree/alphabet.js";
import { checkRead } from "../utilities/sharedRead.js";
import { transientReadFailure } from "./helpers.js";
import { RecordReader } from "./recordReader.js";

/** The peer to ask first for a zone: its known owner, else the nearest. */
export function _zonePeer(collection, location) {
  return (
    this._knownOwner(zoneKey(collection, location), null) ||
    this._table.nearest(zoneKeyID(collection, location))
  );
}

/**
 * GET /records: the records under a zone, through the peer that holds it.
 * @returns {Promise<ReturnType<typeof import("../wire/records.js").decodeRecords>>}
 */
export async function readRecords(collection, location, limit = 1000, options = {}) {
  await this.whenReady();
  const peer = this._zonePeer(collection, location);
  if (!peer) throw new Error("No peer for a record read");
  return this._enqueueWire(
    peer,
    "readRecords",
    () =>
      this._api.readRecords(this._protocol, peer, collection, location, limit, this._wireOpts({ signal: options.signal })),
    { collection, location },
    options.signal,
  );
}

/**
 * GET /records?mode=local: the records stored at exactly `location`, from
 * the peer that holds it. A 409 names the owner, which is asked next and
 * remembered. Records above maximum depth sit at an exact address too.
 * @param {{ payloads?: boolean, filters?: Record<string, string>, signal?: AbortSignal }} [options]
 */
export async function readLocalRecords(collection, location, limit = 1000, options = {}) {
  await this.whenReady();
  const key = zoneKey(collection, location);
  const id = zoneKeyID(collection, location);
  const tried = new Set();
  let peer = this._knownOwner(key, tried);
  let lastError;
  for (let attempt = 0; attempt < this._attempts; attempt++) {
    checkRead(options.signal);
    peer ??= this._nearestExcluding(id, tried);
    if (!peer) break;
    tried.add(peer.hash());
    const target = peer;
    try {
      const records = await this._enqueueWire(
        target,
        "readLocalRecords",
        () => this._api.readLocalRecords(this._protocol, target, collection, location, limit, this._wireOpts(options)),
        { collection, location },
        options.signal,
      );
      this._rememberOwner(key, target);
      return records;
    } catch (error) {
      checkRead(options.signal);
      const status = error?.response?.status;
      if (status !== 409 && error?.code !== "ERR_NETWORK" && !transientReadFailure(error)) throw error;
      lastError = error;
      const owner = error.response?.owner;
      peer = owner ? this._foldRedirects([{ ...owner, location }]).get(location) : null;
      if (peer && tried.has(peer.hash())) peer = null;
    }
  }
  throw lastError ?? new Error("No peer for a local record read");
}

/** The records of a zone this session holds, or null; `stale` past their TTL. */
export function peekRecords(collection, location) {
  return this._recordReader().peek(collection, location);
}

/**
 * Every record under a zone, as Records, cached for the session and checked
 * complete against the zone's count.
 */
export function loadRecords(collection, location, maxItems = 1000, options = {}) {
  return this._recordReader().load(collection, location, maxItems, options);
}

// Ingress reads the records under the zone in one call. Direct navigation
// reads the records at the zone from their owner, and its child zones; the
// reader descends into them.
export function _recordReader() {
  return (this._records ??= new RecordReader(async (collection, location, options = {}) => {
    const direct = this._readNavigation === "direct";
    const point = location.length === WIDTH;
    const records =
      direct || point
        ? await this.readLocalRecords(collection, location, options.maxItems, options)
        : await this.readRecords(collection, location, options.maxItems, options);
    const rows = Object.create(null);
    for (const record of records) {
      if (!record.location || record.location.includes(":") || !record.id) throw new Error("Invalid record");
      const key = record.location + ":" + record.id;
      if (Object.hasOwn(rows, key)) throw new Error("Duplicate record");
      rows[key] = { count: 1, metrics: record.metrics };
    }
    if (direct && !point) {
      const zones = await this.readZones(collection, [location], { ...options, refresh: true });
      for (const zone of zones.get(location) ?? []) {
        const child = zone.hash();
        if (child !== location) rows[child] = { count: zone.count() };
      }
    }
    return rows;
  }));
}
