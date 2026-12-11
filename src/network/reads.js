// Reads of zones: GET /blocks, through the batching, the in-flight table and
// the one cache. readBlocks hands back the IXB2 answers; readZone is a view
// of one zone of the same answers as Zones and Records. Every zone asked comes back in
// one of three states: with rows (in an answer), empty, or unresolved (no
// peer could say: unknown, ask again later), never counted as empty.

import { ROOT, parent, zoneKeyID } from "../tree/alphabet.js";
import { blocksToElements } from "../wire/block.js";
import { checkRead, transientFailure } from "../api/transport.js";
import { SharedRead } from "./scheduler.js";
import { BlockBatch, mergeOutcomes } from "./batch.js";
import { ZoneCache, childBlocks } from "./cache.js";
import { debugEnabled, debugLog, signed } from "./debug.js";

/** The read modes of core/docs/protocol/read-modes.md. */
export const MODES = Object.freeze(["local", "routed", "fresh"]);

export function checkMode(mode, allowed = MODES) {
  if (!allowed.includes(mode))
    throw new RangeError(`Expected a read mode among ${allowed.join(", ")}, got ${mode}`);
  return mode;
}

/** IXB2 metric width: float32 unless float64 is asked for. */
export function checkWidth(width) {
  if (width !== "f32" && width !== "f64")
    throw new RangeError(`Expected a metric width f32 or f64, got ${width}`);
  return width;
}

const zonesWithRows = (answer) => new Set(answer.blocks.map((block) => block.parent || ROOT));

export class Reads {
  /**
   * @param {{
   *   link: import("./index.js").Link,
   *   peers: import("./peers.js").Peers,
   *   stats: import("./stats.js").ReadStats,
   *   mode: "local" | "routed",
   *   width: "f32" | "f64",
   *   cacheBytes: number,
   *   freshMaxAge: number,
   *   maxZones: number,
   *   maxParallel: number,
   *   attempts: number,
   * }} options
   */
  constructor({
    link,
    peers,
    stats,
    mode,
    width,
    cacheBytes,
    freshMaxAge,
    maxZones,
    maxParallel,
    attempts,
  }) {
    this.link = link;
    this.peers = peers;
    this.stats = stats;
    this.mode = checkMode(mode, ["local", "routed"]);
    this.width = checkWidth(width);
    this.freshMaxAge = freshMaxAge;
    this.attempts = attempts;
    this.cache = new ZoneCache({ budgetBytes: cacheBytes });
    /** in-flight key → { read: SharedRead, fresh: boolean } */
    this.inflight = new Map();
    this.batch = new BlockBatch({
      maxZones,
      maxParallel,
      request: (collection, zones, fresh, signal, plan) =>
        this._request(
          collection,
          zones,
          plan ?? this._plan({ mode: fresh ? "fresh" : this.mode }),
          signal,
        ),
    });
  }

  /**
   * How one read goes on the wire. A local read follows the owners itself,
   * asking each with mode=local; a routed or fresh read asks the ingress. A
   * fresh read on a session that reads locally follows the owners too: it
   * goes past the session's cache, not through another node.
   */
  _plan({ mode = this.mode, width = this.width, columns = null, maxAge } = {}) {
    checkMode(mode);
    checkWidth(width);
    if (
      columns !== null &&
      (!Array.isArray(columns) || !columns.length || !columns.every(Number.isInteger))
    )
      throw new RangeError("Expected columns as a nonempty list of metric positions");
    const fresh = mode === "fresh";
    const route = mode === "local" || (fresh && this.mode === "local") ? "local" : "routed";
    const metricsKey = columns ? `${width}:${columns.join(",")}` : width;
    return {
      route,
      wireMode: route === "local" ? "local" : mode,
      fresh,
      width,
      columns,
      metrics: metricsKey,
      key: `${route};${route === "local" ? "local" : mode};${metricsKey}`,
      maxAge: maxAge ?? (fresh ? this.freshMaxAge : Infinity),
      // The session's batch takes its own reads and the fresh ones, on the
      // session's route: one fresh reader makes the whole batch fresh.
      session: (mode === this.mode || fresh) && width === this.width && columns === null,
    };
  }

  /**
   * GET /blocks: the IXB2 answers that carry the zones asked.
   * @param {string} collection
   * @param {string[]} zones
   * @param {{
   *   mode?: "local" | "routed" | "fresh",
   *   width?: "f32" | "f64",
   *   columns?: number[] | null,
   *   maxAge?: number,
   *   signal?: AbortSignal,
   *   timeoutMs?: number,
   * }} [options] `mode` defaults to the session's; `maxAge` (ms) is the age
   *   under which this session's cached answer serves the read: unbounded by
   *   default, the network's `freshMaxAge` for a fresh read, 0 never.
   * @returns {Promise<{ answers: import("../api/blocks.js").Answer[], empty: string[], unresolved: string[] }>}
   *   An answer is a whole response: it can carry zones of other readers
   *   merged in the same request, and two readers of one zone share its
   *   buffer (transferring it detaches it for both, and it leaves the cache).
   */
  async readBlocks(collection, zones, options = {}) {
    checkRead(options.signal);
    const wanted = [...new Set((zones ?? []).map(String))].filter(Boolean);
    if (wanted.length === 0) return { answers: [], empty: [], unresolved: [] };
    const plan = this._plan(options);

    const answers = new Set();
    const empty = [];
    const missing = [];
    const at = Date.now();
    let hits = 0;
    for (const zone of wanted) {
      const entry = this.cache.get(ZoneCache.key(collection, zone, plan.metrics));
      if (!entry || at - entry.at >= plan.maxAge) {
        missing.push(zone);
        continue;
      }
      hits++;
      if (entry.answer) answers.add(entry.answer);
      else empty.push(zone);
    }
    if (hits) this.stats.onCacheHit(hits, { fresh: plan.fresh });
    if (missing.length === 0) return { answers: [...answers], empty, unresolved: [] };

    const outcome = await this._join(collection, missing, plan, options);
    for (const answer of outcome.answers) answers.add(answer);
    const asked = new Set(missing);
    const emptied = new Set([...empty, ...outcome.empty.filter((zone) => asked.has(zone))]);
    const rows = new Set();
    for (const answer of answers) for (const zone of zonesWithRows(answer)) rows.add(zone);
    return {
      answers: [...answers],
      empty: wanted.filter((zone) => emptied.has(zone) && !rows.has(zone)),
      unresolved: wanted.filter((zone) => !emptied.has(zone) && !rows.has(zone)),
    };
  }

  /**
   * The children of one zone as Zones and Records, built from the blocks of
   * readBlocks: [] for a zone read empty, null for an unresolved zone (it is
   * unknown). Reads of one tick share their `/blocks` requests.
   * @returns {Promise<Array<import("../tree/record.js").Record | import("../tree/zone.js").Zone> | null>}
   */
  async readZone(collection, zone, options = {}) {
    const { answers, empty } = await this.readBlocks(collection, [zone], options);
    if (empty.length > 0) return [];
    const blocks = answers.flatMap((answer) => childBlocks(answer, zone));
    if (blocks.length === 0) return null;
    const below = (element) =>
      zone === ROOT ? element.hash() !== ROOT : element.hash().length > zone.length;
    return blocksToElements(collection, blocks).filter(below);
  }

  /** Joins the reads already on the wire for these zones, and starts one for the rest. */
  async _join(collection, zones, plan, options) {
    const prefix = `${plan.route};${plan.metrics};${collection}/`;
    const joined = new Set();
    const rest = [];
    for (const zone of zones) {
      const inflight = this.inflight.get(prefix + zone);
      if (inflight && !inflight.read.controller.signal.aborted && (inflight.fresh || !plan.fresh)) {
        joined.add(inflight.read);
        this.stats.onCoalescedJoin(1);
      } else {
        rest.push(zone);
      }
    }
    if (rest.length > 0) {
      const read = new SharedRead((signal) => {
        checkRead(signal);
        // A read that is not the session's merges only with reads of its plan.
        return this.batch.submit(collection, rest, plan.fresh, signal, plan.session ? null : plan);
      }, options.timeoutMs ?? 15000);
      this._track(prefix, rest, read, plan.fresh);
      joined.add(read);
    }
    const settled = await Promise.allSettled([...joined].map((read) => read.join(options.signal)));
    checkRead(options.signal);
    const outcomes = settled.filter((s) => s.status === "fulfilled").map((s) => s.value);
    const failure = settled.find((s) => s.status === "rejected");
    // One failed read does not hide what the others brought.
    if (failure && outcomes.length === 0) throw failure.reason;
    return mergeOutcomes(outcomes);
  }

  /** Publishes a read as the in-flight read of its zones until it settles. */
  _track(prefix, zones, read, fresh) {
    const entry = { read, fresh };
    const keys = zones.map((zone) => prefix + zone);
    for (const key of keys) this.inflight.set(key, entry);
    const release = () => {
      for (const key of keys) if (this.inflight.get(key) === entry) this.inflight.delete(key);
    };
    read.controller.signal.addEventListener("abort", release, { once: true });
    const finish = () => {
      read.controller.signal.removeEventListener("abort", release);
      release();
    };
    read.promise.then(finish, finish);
  }

  /** One request of zones on its route; what it settled goes to the cache. */
  async _request(collection, zones, plan, signal) {
    checkRead(signal);
    this.peers.discoverPeriodically();
    const outcome =
      plan.route === "local"
        ? await this._local(collection, zones, plan, signal)
        : await this._routed(collection, zones, plan, signal);
    const at = Date.now();
    const keep = (zone, answer) => {
      const { before, after } = this.cache.put(
        ZoneCache.key(collection, zone, plan.metrics),
        answer,
        at,
      );
      if (!plan.fresh || before === null || before === after) return;
      this.stats.onZoneDelta(zone, after - before);
      if (debugEnabled("refresh"))
        debugLog("refresh", "zone moved", {
          zone,
          was: before,
          now: after,
          delta: signed(after - before),
        });
    };
    const asked = new Set(zones);
    for (const answer of outcome.answers)
      for (const zone of zonesWithRows(answer)) if (asked.has(zone)) keep(zone, answer);
    for (const zone of outcome.empty) keep(zone, null);
    return outcome;
  }

  _options(plan, signal, extra = {}) {
    return this.link.options({ signal, width: plan.width, columns: plan.columns, ...extra });
  }

  /** A routed read: the ingress answers every zone, retried on another peer when it fails. */
  async _routed(collection, zones, plan, signal) {
    for (let attempts = this.attempts; ;) {
      checkRead(signal);
      await this.link.ready();
      let peer = this.peers.ingress();
      if (!peer) {
        await this.peers.discoverPeers();
        peer = this.peers.ingress();
      }
      if (!peer) throw new Error("Failed to find peers with bootstrap hosts.");
      try {
        const mode = plan.wireMode === "routed" ? undefined : plan.wireMode;
        const answer = await this.link.call(
          peer,
          "readBlocks",
          () =>
            this.link.api.readBlocks(
              this.link.protocol,
              peer,
              collection,
              zones,
              this._options(plan, signal, { mode, routingKey: this.peers.routingKey }),
            ),
          { collection, location: zones[0], locations: zones, mode: plan.wireMode },
          signal,
        );
        checkRead(signal);
        this.peers.adoptIngress(answer.ingress);
        const rows = zonesWithRows(answer);
        // A routed answer names no holder; a zone it redirects is not empty.
        const unknown = new Set([...answer.unresolved, ...answer.redirects.map((r) => r.location)]);
        return {
          answers: answer.blocks.length ? [answer] : [],
          empty: zones.filter((zone) => !rows.has(zone) && !unknown.has(zone)),
          unresolved: zones.filter((zone) => unknown.has(zone) && !rows.has(zone)),
        };
      } catch (error) {
        checkRead(signal);
        if (transientFailure(error)) throw error;
        const status = error?.response?.status ?? null;
        this.peers.drop(peer, status === null);
        console.warn(
          `Failed to read blocks via peer ${peer.hash()}${status === null ? " (unreachable)" : ` (HTTP ${status})`}. Retrying with a different peer...`,
        );
        if (--attempts === 0) throw new Error("Failed to read blocks after multiple attempts.");
      }
    }
  }

  /**
   * A local read: each zone asked of its owner with mode=local, the
   * redirects followed and regrouped by owner; a zone no peer names is asked
   * of the peer nearest its parent. A zone one peer leaves unresolved is
   * asked of another. Nodes never relay it.
   */
  async _local(collection, zones, plan, signal) {
    await this.link.ready();
    if (!this.peers.ingress()) await this.peers.discoverPeers();
    else await this.peers.discoverIfThin();

    /** @type {Map<string, { via: Set<string>, probe: string, peer: import("../wire/peers.js").Peer | null }>} */
    const pending = new Map(
      zones.map((zone) => [zone, { via: new Set(), probe: zone, peer: null }]),
    );
    const outcome = { answers: [], empty: [], unresolved: [] };
    const rounds = Math.max(8, this.attempts * zones.length);
    for (let round = 0; round < rounds && pending.size > 0; round++) {
      checkRead(signal);
      const groups = new Map();
      for (const [zone, state] of pending) {
        const peer =
          state.peer ??
          this.peers.owner(collection, zone, state.via) ??
          this.peers.nearest(zoneKeyID(collection, state.probe), state.via);
        // A table too thin to route it: unresolved, never empty.
        if (!peer) continue;
        const group = groups.get(peer.hash()) ?? { peer, zones: [] };
        group.zones.push(zone);
        groups.set(peer.hash(), group);
      }
      if (groups.size === 0) break;
      await Promise.all(
        [...groups.values()].map((group) =>
          this._localRound(collection, group, pending, plan, signal, outcome),
        ),
      );
    }
    outcome.unresolved.push(...pending.keys());
    return outcome;
  }

  async _localRound(collection, { peer, zones }, pending, plan, signal, outcome) {
    let answer;
    try {
      answer = await this.link.call(
        peer,
        "readBlocks",
        () =>
          this.link.api.readBlocks(
            this.link.protocol,
            peer,
            collection,
            zones,
            this._options(plan, signal, { mode: "local" }),
          ),
        { collection, location: zones[0], locations: zones, mode: "local" },
        signal,
      );
    } catch (error) {
      checkRead(signal);
      if (!transientFailure(error))
        this.peers.drop(peer, (error?.response?.status ?? null) === null);
      for (const zone of zones) {
        const state = pending.get(zone);
        if (!state) continue;
        state.via.add(peer.hash());
        state.peer = null;
      }
      if (debugEnabled("blocks"))
        debugLog("blocks", "local read failed", { peer: peer.hash(), zones: zones.length });
      return;
    }
    checkRead(signal);
    const rows = zonesWithRows(answer);
    const unresolved = new Set(answer.unresolved);
    const next = this.peers.learn(answer.redirects);
    const named = new Set(answer.redirects.map((redirect) => redirect.location));
    if (answer.blocks.length > 0) outcome.answers.push(answer);
    for (const zone of zones) {
      const state = pending.get(zone);
      if (!state) continue;
      state.via.add(peer.hash());
      if (rows.has(zone)) {
        this.peers.rememberOwner(collection, zone, peer);
        pending.delete(zone);
        continue;
      }
      const owner = next.get(zone);
      if (owner) {
        if (state.via.has(owner.hash())) {
          // A routing cycle proves no emptiness: the zone stays unknown.
          pending.delete(zone);
          outcome.unresolved.push(zone);
          continue;
        }
        state.peer = owner;
        this.stats.onRedirectFollow();
        if (debugEnabled("blocks"))
          debugLog("blocks", "local redirect follow", {
            zone,
            from: peer.hash(),
            to: owner.hash(),
          });
        continue;
      }
      if (named.has(zone)) {
        // A holder this session cannot reach: the zone stays unknown.
        pending.delete(zone);
        outcome.unresolved.push(zone);
        continue;
      }
      if (unresolved.has(zone)) {
        // This peer cannot say: another one is asked.
        state.peer = null;
        continue;
      }
      // Neither rows nor a holder: the peer nearest the parent is asked,
      // for the same zone. A peer already asked is nearest that parent
      // too: its answer stands for it, and the probe goes up. The root
      // reached so settles the zone empty.
      let probe = state.probe;
      let nearer = null;
      let stands = true;
      while (probe !== ROOT) {
        probe = parent(probe);
        nearer = this.peers.nearest(zoneKeyID(collection, probe));
        stands = nearer !== null && state.via.has(nearer.hash());
        if (!stands) break;
      }
      if (stands) {
        outcome.empty.push(zone);
        pending.delete(zone);
        continue;
      }
      // No peer at all leaves the zone pending: unresolved.
      state.probe = probe;
      state.peer = nearer;
    }
  }

  /** Forgets what this session read of a zone and of every zone above it. */
  forgetWritten(collection, zone) {
    this.cache.deleteZoneAndAbove(collection, zone);
  }

  /** Zones read empty go: a table that grew may route them now. */
  forgetEmpty() {
    this.cache.deleteEmpty();
  }

  clear() {
    this.cache.clear();
    this.inflight.clear();
  }
}
