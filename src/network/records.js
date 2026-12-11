// Records: GET /records in its two modes, and the cached inventory of a zone
// that walks read (Nearby, the heat worker's points).

import { WIDTH, zoneKeyID } from "../tree/alphabet.js";
import { checkRead, transientFailure } from "../api/transport.js";
import { checkMode } from "./reads.js";
import { Inventory } from "./inventory.js";

export class Records {
  /**
   * @param {{
   *   link: import("./index.js").Link,
   *   peers: import("./peers.js").Peers,
   *   reads: import("./reads.js").Reads,
   *   attempts: number,
   * }} options
   */
  constructor({ link, peers, reads, attempts }) {
    this.link = link;
    this.peers = peers;
    this.reads = reads;
    this.attempts = attempts;
    // A routed session reads a zone's records in one call; a local session
    // reads the records stored at the zone from its owner, and the zone's
    // children, which the inventory descends into.
    this.inventory = new Inventory(async (collection, zone, { signal, maxRecords }) => {
      const local = reads.mode === "local";
      const point = zone.length === WIDTH;
      const mode = local || point ? "local" : "routed";
      const records = await this.read(collection, zone, { mode, limit: maxRecords, signal });
      const rows = Object.create(null);
      for (const record of records) {
        if (!record.location || record.location.includes(":") || !record.id)
          throw new Error("Invalid record");
        const key = record.location + ":" + record.id;
        if (Object.hasOwn(rows, key)) throw new Error("Duplicate record");
        rows[key] = { count: 1, metrics: record.metrics };
      }
      if (local && !point) {
        const zones = await reads.readZones(collection, [zone], { mode: "fresh", signal });
        const children = zones.get(zone);
        if (!children) throw new Error(`Zone ${collection}/${zone} unresolved`);
        for (const child of children)
          if (child.hash() !== zone) rows[child.hash()] = { count: child.count() };
      }
      return rows;
    });
  }

  /**
   * GET /records.
   * @param {string} collection
   * @param {string} zone
   * @param {{
   *   mode?: "local" | "routed",
   *   limit?: number,
   *   cache?: boolean,
   *   signal?: AbortSignal,
   *   timeoutMs?: number,
   * }} [options] `mode`: routed (the default), the records of the zone and
   *   below wherever they are held; local, the records stored at exactly the
   *   zone, from the peer that holds it (a 409 names the owner, asked next
   *   and remembered). `cache`: the zone's whole inventory as Records, kept
   *   for the session (cachedRecords) and checked complete against the
   *   zone's count, read the way the session reads (`mode` is not taken).
   */
  readRecords(collection, zone, { mode = "routed", limit = 1000, cache = false, ...options } = {}) {
    if (cache) return this.inventory.load(collection, zone, limit, options);
    return this.read(collection, zone, {
      mode: checkMode(mode, ["local", "routed"]),
      limit,
      ...options,
    });
  }

  /**
   * The inventory of a zone this session holds (readRecords with `cache`),
   * or null; `stale` once older than its time to live.
   * @returns {{ records: import("../tree/record.js").Record[], stale: boolean } | null}
   */
  cachedRecords(collection, zone) {
    return this.inventory.peek(collection, zone);
  }

  async read(collection, zone, { mode, limit, signal, timeoutMs }) {
    await this.link.ready();
    const call = (peer) =>
      this.link.call(
        peer,
        "readRecords",
        () =>
          this.link.api.readRecords(
            this.link.protocol,
            peer,
            collection,
            zone,
            this.link.options({ mode, limit, signal, timeoutMs }),
          ),
        { collection, location: zone, mode },
        signal,
      );
    if (mode === "routed") {
      const peer = this.peers.zonePeer(collection, zone);
      if (!peer) throw new Error("No peer for a record read");
      return call(peer);
    }
    const tried = new Set();
    let peer = this.peers.owner(collection, zone, tried);
    let failure;
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      checkRead(signal);
      peer ??= this.peers.nearest(zoneKeyID(collection, zone), tried);
      if (!peer) break;
      tried.add(peer.hash());
      const target = peer;
      try {
        const records = await call(target);
        this.peers.rememberOwner(collection, zone, target);
        return records;
      } catch (error) {
        checkRead(signal);
        if (
          error?.response?.status !== 409 &&
          error?.code !== "ERR_NETWORK" &&
          !transientFailure(error)
        )
          throw error;
        failure = error;
        const owner = error.response?.owner;
        peer = owner ? this.peers.learn([{ ...owner, location: zone }]).get(zone) : null;
        if (peer && tried.has(peer.hash())) peer = null;
      }
    }
    throw failure ?? new Error("No peer for a local record read");
  }

  /** Forgets the inventory of a zone written and of every zone above it. */
  forgetWritten(collection, zone) {
    this.inventory.forget(collection, zone);
  }

  clear() {
    this.inventory.clear();
  }
}
