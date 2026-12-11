// One session with an Indexus mesh: whom it knows (peers.js), the zones it
// reads (reads.js, with the one cache), records (records.js), writes
// (writes.js) and per-peer observations (observed.js), every peer call
// through one scheduler (scheduler.js). The modules share no hidden state:
// each gets what it uses.

import { API } from "../api/index.js";
import { ROOT } from "../tree/alphabet.js";
import { Scheduler } from "./scheduler.js";
import { Peers } from "./peers.js";
import { Reads } from "./reads.js";
import { Records } from "./records.js";
import { Writes } from "./writes.js";
import { Observed } from "./observed.js";
import { ReadStats } from "./stats.js";
import { debugEnabled, debugLog } from "./debug.js";

/**
 * What every module calls the network through.
 * @typedef {{
 *   api: API,
 *   protocol: string,
 *   gateway: string | null,
 *   options: (extra?: object) => object,
 *   call: <T>(peer: object | null, method: string, fn: () => Promise<T>, event?: object, signal?: AbortSignal) => Promise<T>,
 *   ready: () => Promise<void>,
 * }} Link
 */

export class Network {
  /**
   * @param {{
   *   hosts: string[],
   *   api?: API,
   *   protocol?: string,
   *   gateway?: string,
   *   mode?: "routed" | "local",
   *   width?: "f32" | "f64",
   *   concurrency?: number,
   *   cacheBytes?: number,
   *   freshMaxAge?: number,
   *   maxZones?: number,
   *   maxParallel?: number,
   *   seeds?: object[],
   *   discovery?: boolean,
   *   discoveryIntervalMs?: number,
   *   discoveryThinMs?: number,
   *   discoveryMax?: number,
   * }} options
   *   - `hosts`: bootstrap hosts, `ip|port`.
   *   - `gateway` (e.g. `http://127.0.0.1:5173/api/p2p`) routes every peer
   *     call through one origin, so a browser is not capped at ~6 sockets
   *     per node.
   *   - `mode`: how this session reads zones (read-modes.md): `routed`
   *     through its ingress, or `local`, following the owners itself.
   *   - `width`: IXB2 metrics, `f32` or `f64` for sums that must stay exact
   *     past 24 bits.
   *   - `concurrency`: peer calls in flight. `cacheBytes`: the budget of the
   *     zone cache. `freshMaxAge` (ms): a cached zone younger than this still
   *     serves a fresh read, so that repeated repair passes do not chain
   *     into a storm.
   *   - `maxZones`, `maxParallel`: zones per `/blocks` request, and requests
   *     of one batch at once.
   *   - `seeds`: contacts a previous session ended on (listPeers()), routed
   *     before the bootstrap hosts answer.
   *   - `discovery`: ask `/peers?near` once at start, then at most every
   *     `discoveryIntervalMs`, and before a local read on a thin table at
   *     most every `discoveryThinMs`; keep at most `discoveryMax` per answer.
   */
  constructor({
    hosts,
    api = new API(),
    protocol = "http",
    gateway = null,
    mode = "routed",
    width = "f32",
    concurrency = 50,
    cacheBytes = 64 << 20,
    freshMaxAge = 5000,
    maxZones = 128,
    maxParallel = concurrency,
    seeds = [],
    discovery = true,
    discoveryIntervalMs = 30000,
    discoveryThinMs = 60000,
    discoveryMax = 64,
  }) {
    if (!Array.isArray(hosts)) throw new TypeError("Network requires its bootstrap hosts");
    this.concurrency = concurrency;
    this._stats = new ReadStats();
    /** @type {null | ((event: object) => void)} */
    this._onActivity = null;
    /** @type {null | ((stats: object) => void)} */
    this._onStats = null;
    const attempts = 3;
    this.scheduler = new Scheduler(concurrency, (phase, peer, event) =>
      this._observe(phase, peer, event),
    );
    const gatewayOrigin =
      typeof gateway === "string" && gateway.trim() ? gateway.replace(/\/$/, "") : null;
    /** @type {Link} */
    const link = {
      api,
      protocol,
      gateway: gatewayOrigin,
      options: (extra = {}) => (gatewayOrigin ? { gateway: gatewayOrigin, ...extra } : extra),
      call: (peer, method, fn, event, signal) =>
        this.scheduler.run(peer, method, fn, event, signal),
      ready: () => this.whenReady(),
    };
    this.link = link;
    this.peers = new Peers({
      link,
      hosts,
      seeds,
      discovery,
      discoveryIntervalMs,
      discoveryThinMs,
      discoveryMax,
      // Zones a thinner table answered empty deserve another read.
      onGrow: () => this.reads.forgetEmpty(),
    });
    this.reads = new Reads({
      link,
      peers: this.peers,
      stats: this._stats,
      mode,
      width,
      cacheBytes,
      freshMaxAge,
      maxZones,
      maxParallel,
      attempts,
    });
    this.records = new Records({ link, peers: this.peers, reads: this.reads, attempts });
    this.writes = new Writes({
      link,
      peers: this.peers,
      attempts,
      onWritten: (collection, location) => {
        this.reads.forgetWritten(collection, location);
        this.records.forgetWritten(collection, location);
      },
    });
    this.observed = new Observed({ link });
    /** @type {Map<string, Promise<object | null>>} */
    this._descriptions = new Map();
    this._ready = this.peers.discoverPeers();
  }

  /** How this session reads zones: "routed" or "local". */
  get mode() {
    return this.reads.mode;
  }

  /** The age (ms) under which a cached zone still serves a fresh read. */
  get freshMaxAge() {
    return this.reads.freshMaxAge;
  }

  /** Resolves once the bootstrap hosts answered or failed. */
  whenReady() {
    return this._ready;
  }

  // --- Peers

  /** POST /peers to the bootstrap hosts, then one /peers?near. */
  discoverPeers() {
    return this.peers.discoverPeers();
  }

  /** GET /peers?near: the neighbors of this session's key, added to the table. */
  discoverMesh(from = null) {
    return this.peers.discoverMesh(from);
  }

  /** @returns {{ hash: string, ip: string, port: number, host: string, ingress: boolean }[]} */
  listPeers() {
    return this.peers.list();
  }

  /** Removes a peer and refuses it for the rest of the session. */
  forgetPeer(hash) {
    return this.peers.forget(hash);
  }

  /** The session key in the routing alphabet. */
  routingKeyHash() {
    return this.peers.routingKeyHash();
  }

  // --- Reads and writes (core/docs/protocol/http.md)

  /** GET /blocks: see Reads#readBlocks. */
  readBlocks(collection, zones, options) {
    return this.reads.readBlocks(collection, zones, options);
  }

  /** GET /blocks, as Zones and Records: see Reads#readZones. */
  readZones(collection, zones, options) {
    return this.reads.readZones(collection, zones, options);
  }

  /** GET /records: see Records#readRecords. */
  readRecords(collection, zone, options) {
    return this.records.readRecords(collection, zone, options);
  }

  /** The cached inventory of a zone, or null: see Records#cachedRecords. */
  cachedRecords(collection, zone) {
    return this.records.cachedRecords(collection, zone);
  }

  /** POST /records: see Writes#writeRecords. */
  writeRecords(collection, records, options) {
    return this.writes.writeRecords(collection, records, options);
  }

  /** Writes one record. */
  writeRecord(collection, record, options) {
    return this.writes.writeRecords(collection, [record], options);
  }

  /** Deletes one record: only its location and id are read. */
  deleteRecord(collection, { location, id, requestId }, options) {
    return this.writes.writeRecords(
      collection,
      [{ location, id, requestId, delete: true }],
      options,
    );
  }

  /** GET /children on one peer: see Observed#readLocalChildren. */
  readLocalChildren(collection, zone, options) {
    return this.observed.readLocalChildren(collection, zone, options);
  }

  /** GET /fingerprint on one peer: see Observed#readLocalFingerprint. */
  readLocalFingerprint(collection, zone, options) {
    return this.observed.readLocalFingerprint(collection, zone, options);
  }

  /** A collection as the given peers observe it: see Observed#readObservedCollection. */
  readObservedCollection(collection, options) {
    return this.observed.readObservedCollection(collection, options);
  }

  /** A cut compared on one peer: see Observed#refreshObservedCut. */
  refreshObservedCut(collection, locations, options) {
    return this.observed.refreshObservedCut(collection, locations, options);
  }

  /**
   * GET /content through the peer that holds `location`.
   * @param {{ path: string, compression?: string, consume: (response: Response) => Promise<any>, signal?: AbortSignal }} options
   */
  async readContent(collection, location, options = {}) {
    if (typeof options.consume !== "function")
      throw new Error("Content read requires a stream consumer");
    await this.whenReady();
    const peer = this.peers.zonePeer(collection, location);
    if (!peer) throw new Error("No peer for content read");
    return this.link.call(
      peer,
      "readContent",
      () =>
        this.link.api.readContent(this.link.protocol, peer, collection, this.link.options(options)),
      { collection, location },
      options.signal,
    );
  }

  /**
   * GET /collection/<name>: the collection's description, read once and
   * kept (it never changes under its name); null for a collection without
   * one. A failed read is not kept.
   */
  collectionDescription(collection, options = {}) {
    let pending = this._descriptions.get(collection);
    if (!pending) {
      pending = (async () => {
        await this.whenReady();
        const peer = this.peers.zonePeer(collection, ROOT);
        if (!peer) throw new Error("No peer for a collection description");
        return this.link.api.readCollection(
          this.link.protocol,
          peer,
          collection,
          this.link.options({ signal: options.signal }),
        );
      })();
      this._descriptions.set(collection, pending);
      pending.catch(() => {
        if (this._descriptions.get(collection) === pending) this._descriptions.delete(collection);
      });
    }
    return pending;
  }

  // --- Cache, stats and activity

  /**
   * Forgets what this session read, so the next reads go to the wire.
   * @param {{ owners?: boolean, stats?: boolean }} [options] `owners`
   *   (default true) also forgets the owners learned from redirects;
   *   `stats` (default false) resets the read stats.
   */
  clearCache({ owners = true, stats = false } = {}) {
    this.reads.clear();
    this.records.clear();
    if (owners) this.peers.owners.clear();
    if (stats) this._stats.reset();
    this._emitStats();
  }

  /** Counters of this session's `/blocks` reads. */
  stats() {
    const cache = this.reads.cache;
    return this._stats.snapshot({
      cacheZones: cache.size,
      cacheBytes: cache.bytes,
      cacheBudget: cache.budgetBytes,
      inflightZones: this.reads.inflight.size,
      mode: this.reads.mode,
      freshMaxAge: this.reads.freshMaxAge,
    });
  }

  /** Every peer call, when it starts and when it ends. */
  setActivityHandler(handler) {
    this._onActivity = typeof handler === "function" ? handler : null;
  }

  /** The routing table, each time it changes. */
  setPeersHandler(handler) {
    this.peers.onChange = typeof handler === "function" ? handler : null;
  }

  /** The read stats, when they are reset. */
  setStatsHandler(handler) {
    this._onStats = typeof handler === "function" ? handler : null;
  }

  _emitStats() {
    if (typeof this._onStats !== "function") return;
    try {
      this._onStats(this.stats());
    } catch {
      /* ignore */
    }
  }

  /** A peer call started or ended: read stats, debug lines and the activity handler. */
  _observe(phase, peer, event) {
    const hash = event.hash ?? peer?.hash?.() ?? null;
    const ip = event.ip ?? peer?.ip?.() ?? null;
    const port = event.port ?? peer?.port?.() ?? null;
    const host = event.host ?? (ip != null ? `${ip}|${port}` : null);
    if (event.method === "readBlocks") {
      const zones = event.locations ?? [];
      if (phase === "start") {
        this._stats.onRequestStart({ locations: zones.length || 1, peer: hash });
      } else {
        this._stats.onRequestEnd({
          ok: event.ok !== false,
          ms: event.ms,
          redirects: event.redirects,
        });
        if (event.ok !== false && Number.isFinite(event.bytes))
          this._stats.onPayload({
            bytes: event.bytes,
            wireBytes: event.wireBytes,
            rows: event.rows,
          });
      }
      if (debugEnabled("blocks")) {
        debugLog("blocks", phase === "start" ? "wire request" : "wire response", {
          peer: hash,
          host,
          zones,
          mode: event.mode,
          ok: event.ok,
          ms: event.ms,
          redirects: event.redirects,
        });
      }
    }
    if (typeof this._onActivity !== "function") return;
    try {
      this._onActivity({ phase, ...event, hash, ip, port, host });
    } catch {
      /* ignore */
    }
  }
}
