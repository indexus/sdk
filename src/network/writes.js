// Writes: records go to the peer that holds their zone, one IXRB body per peer.

import { zoneKey } from "../tree/alphabet.js";
import { encodeUrl64 } from "../utilities/url64.js";
import { randomRoutingKey } from "./helpers.js";

/**
 * Write records, and delete those marked `delete: true`. Each record gets a
 * request id when it has none, so that a retried write is applied once. A
 * write tries the peer that holds the zone, then the next; it forgets what
 * this session cached for the zones written and their ancestors.
 * @param {string} collection
 * @param {import("../wire/records.js").RecordFields[]} records
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<void>}
 */
export async function writeRecords(collection, records, options = {}) {
  const pending = records.map((record) => ({
    ...record,
    requestId: record.requestId || encodeUrl64(randomRoutingKey(12)),
  }));
  await this.whenReady();
  if (!this._table.peers().length) await this.discoverPeers();
  const groups = new Map();
  for (const record of pending) {
    const peer = this._zonePeer(collection, record.location);
    if (!peer) throw new Error("Failed to find peers with bootstrap hosts.");
    if (!groups.has(peer.hash())) groups.set(peer.hash(), { peer, records: [] });
    groups.get(peer.hash()).records.push(record);
  }
  await Promise.all([...groups.values()].map(({ peer, records }) => this._writeTo(peer, collection, records, options)));
}

/** Write one record. */
export function writeRecord(collection, record, options = {}) {
  return this.writeRecords(collection, [record], options);
}

/** Delete one record: only its location and id are read. */
export function deleteRecord(collection, { location, id, requestId }, options = {}) {
  return this.writeRecords(collection, [{ location, id, requestId, delete: true }], options);
}

export async function _writeTo(first, collection, records, options) {
  let peer = first;
  for (let attempts = this._attempts; ; ) {
    try {
      const target = peer;
      const { owner } = await this._enqueueWire(
        target,
        "writeRecords",
        () => this._api.writeRecords(this._protocol, target, collection, records, this._wireOpts(options)),
        { collection, location: records[0].location },
        options.signal,
      );
      this._learnOwner(collection, records, owner);
      for (const record of records) this.invalidateWrite(collection, record.location);
      return;
    } catch (error) {
      if (error?.code === "ERR_CANCELED") throw error;
      if (--attempts === 0) throw new Error("Failed to write records after multiple attempts.", { cause: error });
      // A node that names the owner is alive: go to the owner. Any other
      // failure drops the peer from the table.
      const owner = this._learnOwner(collection, records, error?.response?.owner);
      if (!owner) {
        this._table.remove(peer.id());
        this._notifyPeers();
        console.warn(`Failed to write records via peer ${peer.hash()}. Retrying with a different peer...`);
      }
      peer = owner ?? this._zonePeer(collection, records[0].location);
      if (!peer) throw new Error("Failed to find peers with bootstrap hosts.", { cause: error });
    }
  }
}

/**
 * Remember the owner a node named for the zones of `records`, so the next
 * read or write goes there first.
 * @returns {import("../wire/peers.js").Peer | null}
 */
export function _learnOwner(collection, records, owner) {
  if (!owner) return null;
  const peer = this._foldRedirects(records.map(({ location }) => ({ ...owner, location }))).get(records[0].location);
  if (!peer) return null;
  for (const { location } of records) this._rememberOwner(zoneKey(collection, location), peer);
  return peer;
}
