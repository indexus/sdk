// Writes: records go to the peer that holds their zone, one IXRB body per peer.

import { encodeUrl64 } from "../wire/url64.js";
import { transientFailure } from "../api/transport.js";
import { randomBytes } from "./peers.js";

export class Writes {
  /**
   * @param {{
   *   link: import("./index.js").Link,
   *   peers: import("./peers.js").Peers,
   *   attempts: number,
   *   onWritten: (collection: string, location: string) => void,
   * }} options `onWritten`: forget what the session read of a zone written
   */
  constructor({ link, peers, attempts, onWritten }) {
    this.link = link;
    this.peers = peers;
    this.attempts = attempts;
    this.onWritten = onWritten;
  }

  /**
   * POST /records: writes records, and deletes those marked `delete: true`.
   * Each record gets a request id when it has none, so that a retried write
   * is applied once. The records go grouped by the peer that holds their
   * zone; when a peer applies part of its group and fails, the rest is
   * retried, on the owner it named when it named one.
   * @param {string} collection
   * @param {import("../wire/records.js").RecordFields[]} records
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<{ applied: number }>} records applied, all of them
   */
  async writeRecords(collection, records, options = {}) {
    const pending = records.map((record) => ({
      ...record,
      requestId: record.requestId || encodeUrl64(randomBytes(12)),
    }));
    await this.link.ready();
    if (!this.peers.table.peers().length) await this.peers.discoverPeers();
    const groups = new Map();
    for (const record of pending) {
      const peer = this.peers.zonePeer(collection, record.location);
      if (!peer) throw new Error("Failed to find peers with bootstrap hosts.");
      if (!groups.has(peer.hash())) groups.set(peer.hash(), { peer, records: [] });
      groups.get(peer.hash()).records.push(record);
    }
    await Promise.all(
      [...groups.values()].map(({ peer, records }) =>
        this._writeTo(peer, collection, records, options),
      ),
    );
    return { applied: pending.length };
  }

  async _writeTo(first, collection, records, options) {
    let peer = first;
    let rest = records;
    for (let attempts = this.attempts; ;) {
      try {
        const target = peer;
        const { owner } = await this.link.call(
          target,
          "writeRecords",
          () =>
            this.link.api.writeRecords(
              this.link.protocol,
              target,
              collection,
              rest,
              this.link.options(options),
            ),
          { collection, location: rest[0].location },
          options.signal,
        );
        this._learnOwner(collection, rest, owner);
        this._written(collection, rest);
        return;
      } catch (error) {
        if (error?.code === "ERR_CANCELED") throw error;
        const applied = error?.applied ?? 0;
        this._written(collection, rest.slice(0, applied));
        rest = rest.slice(applied);
        if (rest.length === 0) return;
        if (--attempts === 0)
          throw new Error("Failed to write records after multiple attempts.", { cause: error });
        // A node that names the owner is alive: go to the owner. A busy node
        // is asked again; any other failure drops it from the table.
        const owner = this._learnOwner(collection, rest, error?.response?.owner);
        if (!owner && !transientFailure(error)) {
          this.peers.drop(peer, false);
          console.warn(
            `Failed to write records via peer ${peer.hash()}. Retrying with a different peer...`,
          );
        }
        peer = owner ?? this.peers.zonePeer(collection, rest[0].location);
        if (!peer) throw new Error("Failed to find peers with bootstrap hosts.", { cause: error });
      }
    }
  }

  _written(collection, records) {
    for (const record of records) this.onWritten(collection, record.location);
  }

  /** Remembers the owner a node named for the zones of `records`. */
  _learnOwner(collection, records, owner) {
    if (!owner || !records.length) return null;
    const peer = this.peers
      .learn(records.map(({ location }) => ({ ...owner, location })))
      .get(records[0].location);
    if (!peer) return null;
    for (const { location } of records) this.peers.rememberOwner(collection, location, peer);
    return peer;
  }
}
