// Reads addressed to one explicit peer, and the walks built on them: a
// collection read as the given peers observe it.

import { asyncPool } from "../utilities/network.js";
import { checkRead } from "../utilities/sharedRead.js";
import { ROOT } from "../tree/alphabet.js";
import { walkLocalChildren } from "../walk/walkLocalChildren.js";
import { MAX_CONTENT_RECORDS } from "../api/wire.js";

/** GET /children on `peer`: the child locations of `zone` it holds. */
export function readLocalChildren(peer, collection, zone, options = {}) {
  return this._enqueueWire(
    peer,
    "readLocalChildren",
    () => this._api.readLocalChildren(this._protocol, peer, collection, zone, this._wireOpts(options)),
    { collection, location: zone },
    options.signal,
  );
}

/** GET /fingerprint on `peer`: the fingerprint of the subtree of `zone` it holds. */
export function readLocalFingerprint(peer, collection, zone, options = {}) {
  return this._enqueueWire(
    peer,
    "readLocalFingerprint",
    () => this._api.readLocalFingerprint(this._protocol, peer, collection, zone, this._wireOpts(options)),
    { collection, location: zone },
    options.signal,
  );
}

/**
 * Every record the given peers reveal: their children from the root down,
 * then the records at each location found. The caller supplies the peers. A
 * completed pass covers the addresses those peers revealed during the pass,
 * including records on interior zones; it is never proof of coverage.
 * @param {import("../wire/peers.js").Peer[]} peers
 * @param {string} collection
 * @param {{ maxRequests: number, concurrency?: number, limitPerLocation?: number, signal?: AbortSignal }} options
 */
export async function readObservedCollection(
  peers,
  collection,
  { maxRequests, concurrency = 4, limitPerLocation = MAX_CONTENT_RECORDS, ...options },
) {
  if (!Array.isArray(peers) || peers.length === 0) throw new TypeError("Expected at least one peer");
  if (
    !Number.isSafeInteger(maxRequests) ||
    maxRequests < 1 ||
    !Number.isSafeInteger(limitPerLocation) ||
    limitPerLocation < 1 ||
    limitPerLocation > MAX_CONTENT_RECORDS
  )
    throw new RangeError("Invalid collection read budget");
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new RangeError("Expected a positive integer concurrency");

  let requests = 0;
  const charge = () => {
    checkRead(options.signal);
    if (requests >= maxRequests) throw new RangeError("Collection request budget exhausted");
    requests++;
  };
  const roots = Array.from(peers, (_, i) => ({ peer: String(i), location: ROOT }));
  const pass = await walkLocalChildren(
    { collection, pending: roots },
    {
      maxRequests,
      concurrency,
      signal: options.signal,
      observe: (index, name, location) => {
        charge();
        return this.readLocalChildren(peers[index], name, location, options);
      },
    },
  );
  if (pass.error) throw pass.error;
  if (pass.state.pending.length) throw new RangeError("Collection request budget exhausted");

  const locations = new Map();
  for (const { peer, location } of pass.observations) {
    if (!locations.has(location)) locations.set(location, Number(peer));
  }
  // asyncPool preserves input order and drains started reads on failure.
  // A worker draining a 409 must also stop before starting another call.
  let failed = false;
  const chunks = await asyncPool(
    concurrency,
    [...locations],
    async ([location, first]) => {
      for (let offset = 0; offset < peers.length; offset++) {
        const peer = peers[(first + offset) % peers.length];
        if (failed) return;
        charge();
        try {
          return await this._enqueueWire(
            peer,
            "readLocalRecords",
            () =>
              this._api.readLocalRecords(this._protocol, peer, collection, location, limitPerLocation, this._wireOpts(options)),
            { collection, location },
            options.signal,
          );
        } catch (error) {
          // A 409 is a routing miss: ask the next peer. A budget error or
          // an unavailable owner reaches the caller.
          if (error?.response?.status !== 409 || offset + 1 === peers.length) throw error;
        }
      }
    },
    { onError: () => (failed = true) },
  );
  checkRead(options.signal);
  return { records: chunks.flat(), requests, complete: false };
}
