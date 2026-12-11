// One wave of /blocks: ask the ingress, or ask the owners and follow redirects.

import { Peer } from "../wire/peers.js";
import { zoneKey, zoneKeyID, parent, ROOT } from "../tree/alphabet.js";
import { debugEnabled, debugLog } from "../utilities/debug.js";
import { checkRead } from "../utilities/sharedRead.js";
import { normalizeNavigation, normalizeMetrics, transientReadFailure, zonesWithRows } from "./helpers.js";

/**
 * Publish one read wave as the in-flight owner of every zone it covers, so
 * a parallel drill for the same zone joins it instead of duplicating it.
 * @param {string} collection
 * @param {string[]} locations
 * @param {Promise<any>} promise
 * @param {boolean} refresh
 */
export function _trackInflight(collection, locations, read, refresh) {
  const entry = { read, refresh };
  const keys = locations.map((location) => zoneKey(collection, location));
  for (const key of keys) {
    this._inflight.set(key, entry);
  }
  const release = () => {
    for (const key of keys) {
      if (this._inflight.get(key) === entry) this._inflight.delete(key);
    }
  };
  read.controller.signal.addEventListener("abort", release, { once: true });
  const finish = () => {
    read.controller.signal.removeEventListener("abort", release);
    release();
  };
  read.promise.then(finish, finish);
}

/**
 * One `/blocks` wave for one chunk of zones (after cache filtering).
 * @param {string} collection
 * @param {string[]} locations
 * @param {boolean} [refresh] - ask the node past its own cache too. Dropping
 *   our cache alone only re-reads the same stale answer.
 * @param {{ navigation?: ReadNavigation, metrics?: "f32" | "f64", signal?: AbortSignal }} [options]
 * @returns {Promise<import("./blocks.js").RawChunk>}
 */
export async function _fetchBlocks(collection, locations, refresh = false, options = {}) {
  checkRead(options.signal);
  this._maybeDiscoverMesh();
  const navigation = normalizeNavigation(options.navigation ?? this._readNavigation);
  const metrics = normalizeMetrics(options.metrics ?? this._readMetrics);
  const fetch = navigation === "direct" ? this._fetchDirect : this._fetchIngress;
  return fetch.call(this, collection, locations.slice(), refresh, options.signal, metrics);
}

/**
 * Sticky client-key ingress, deep=true, routing-key header + hint adoption.
 */
export async function _fetchIngress(
  collection,
  stillMissing,
  refresh = false,
  signal,
  metrics,
) {
  let attempts = this._attempts;

  while (true) {
    checkRead(signal);
    await this.whenReady();

    let peer = this.ingressPeer();

    if (!peer) {
      await this.discoverPeers();
      peer = this.ingressPeer();
    }

    if (!peer) {
      throw new Error("Failed to find peers with bootstrap hosts.");
    }

    try {
      const answer = await this._enqueueWire(
        peer,
        "readBlocks",
        () =>
          this._api.readBlocks(
            this._protocol,
            peer,
            collection,
            stillMissing,
            this._wireOpts({
              signal,
              deep: true,
              refresh,
              routingKey: this._routingKey,
              metrics,
            }),
          ),
        {
          collection,
          location: stillMissing[0],
          locations: stillMissing,
          navigation: "ingress",
          refresh,
          deep: true,
          reason: "ingress-chunk",
        },
        signal,
      );

      checkRead(signal);
      this._adoptIngressHint(answer.ingress);
      answer.asked = stillMissing;
      const withRows = zonesWithRows(answer.blocks);
      return {
        responses: [answer],
        empty: stillMissing.filter((location) => !withRows.has(location)),
      };
    } catch (error) {
      checkRead(signal);
      const status = error?.response?.status ?? null;
      if (transientReadFailure(error)) throw error;
      this._table.remove(peer.id());
      if (status === null) {
        this._hintRejected.add(peer.hash());
      }
      this._notifyPeers();
      console.warn(
        `Failed to read blocks via peer ${peer.hash()}${
          status === null ? " (unreachable)" : ` (HTTP ${status})`
        }. Retrying with a different peer...`,
      );
      if (debugEnabled("blocks")) {
        debugLog("blocks", "peer dropped for this read", {
          peer: peer.hash(),
          status,
          blacklisted: status === null,
          locations: stillMissing.length,
          first: stillMissing[0],
          attemptsLeft: attempts - 1,
          navigation: "ingress",
        });
      }

      attempts--;
      if (attempts === 0) {
        throw new Error("Failed to read blocks after multiple attempts.");
      }
    }
  }
}

/**
 * Client-managed ownership following: mode=local, redirects, regroup by
 * owner, parent-key peer fallback, bounded via. Never relies on server-side
 * inter-node deep reads.
 */
export async function _fetchDirect(collection, stillMissing, _refresh, signal, metrics) {
  await this.whenReady();
  if (!this.ingressPeer()) {
    await this.discoverPeers();
  } else if (this._meshDiscovery && this.listPeers().length < 2) {
    // Bootstrap-only table: XOR guesses miss owners we have not learned yet.
    // Pull neighbors before paying redirect RTTs, throttled (peers.js).
    await this._discoverThinTable();
  }

  /** @type {Map<string, { via: Set<string>, probe: string, peer: import("../wire/peers.js").Peer | null }>} */
  const pending = new Map();
  for (const location of stillMissing) {
    pending.set(location, {
      via: new Set(),
      probe: location,
      peer: null,
    });
  }

  /** @type {import("./blocks.js").RawChunk} */
  const out = { responses: [], empty: [] };
  const maxRounds = Math.max(8, this._attempts * stillMissing.length);
  for (let round = 0; round < maxRounds && pending.size > 0; round++) {
    checkRead(signal);
    /** @type {Map<string, { peer: import("../wire/peers.js").Peer, locations: string[], via: string[], metrics?: "f32" | "f64" }>} */
    const groups = new Map();

    for (const [location, state] of pending) {
      let peer = state.peer;
      if (!peer) {
        peer = this._knownOwner(zoneKey(collection, location), state.via);
      }
      if (!peer) {
        const id = zoneKeyID(collection, state.probe);
        peer = this._nearestExcluding(id, state.via);
      }
      if (!peer) {
        // Soft miss: peer table incomplete — do NOT cache []. Discovery may
        // fill the table later; a cached empty would stick forever.
        continue;
      }
      const key = peer.hash();
      let group = groups.get(key);
      if (!group) {
        group = {
          peer,
          locations: [],
          via: [...state.via],
          metrics,
        };
        groups.set(key, group);
      }
      group.locations.push(location);
      for (const name of state.via) {
        if (!group.via.includes(name)) group.via.push(name);
      }
    }

    if (groups.size === 0) break;

    await Promise.all(
      [...groups.values()].map((group) =>
        this._directRound(collection, group, pending, signal, out),
      ),
    );
  }

  // Leftovers that never found a peer stay uncached so a later read
  // retries after mesh discovery. Definitive empties (wire answer + no
  // redirect all the way to ROOT) are already cached inside _directRound.
  return out;
}

/**
 * Fold the peers a `/blocks` answer named into the routing table, then say which
 * one to ask per location.
 *
 * A batch spans zones, so one answer can name several owners at once — that is
 * the only reason a client can regroup the leftovers and finish in one more
 * round. Every named peer is folded in, not just the ones we are about to
 * follow: a read is how a thin table learns the owners it never met, and a
 * location another group already resolved would otherwise drop its peer on the
 * floor. Peers we failed to reach stay out, so a dead route is not re-pinned.
 *
 * @param {Array<{ location?: string, name?: string, ip?: string, port?: number }> | undefined} redirects
 * @returns {Map<string, import("../wire/peers.js").Peer>} location → peer to ask next
 */
export function _foldRedirects(redirects) {
  /** @type {Map<string, import("../wire/peers.js").Peer>} */
  const byLocation = new Map();
  if (!redirects || redirects.length === 0) return byLocation;

  /** @type {Map<string, import("../wire/peers.js").Peer>} */
  const byName = new Map();
  const known = this._knownHashes();
  let added = 0;

  for (const redirect of redirects) {
    const location = redirect?.location;
    const name = redirect?.name;
    const ip = redirect?.ip;
    const port = Number(redirect?.port);
    if (!location || !name || !ip || !(port > 0)) continue;
    if (this._hintRejected.has(name)) continue;

    let peer = byName.get(name);
    if (!peer) {
      try {
        peer = new Peer(name, [ip], port, ip);
      } catch {
        continue;
      }
      byName.set(name, peer);
      if (this._insertPeer(peer, known)) added++;
    }
    byLocation.set(location, peer);
  }

  if (added > 0) {
    // One notify per answer, not per location: a wide batch names many owners.
    this._forgetEmptyZones();
    this._notifyPeers();
    if (debugEnabled("blocks")) {
      debugLog("blocks", "table learned owners from a read", {
        added,
        named: byName.size,
        locations: byLocation.size,
      });
    }
  }
  return byLocation;
}

/**
 * @param {string} collection
 * @param {{ peer: import("../wire/peers.js").Peer, locations: string[], via: string[], metrics?: "f32" | "f64" }} group
 * @param {Map<string, { via: Set<string>, probe: string, peer: import("../wire/peers.js").Peer | null }>} pending
 * @param {import("./blocks.js").RawChunk} out takes the answers that carry
 *   rows, and the zones found empty
 */
export async function _directRound(collection, group, pending, signal, out) {
  const { peer, locations, via, metrics } = group;
  try {
    const answer = await this._enqueueWire(
      peer,
      "readBlocks",
      () =>
        this._api.readBlocks(
          this._protocol,
          peer,
          collection,
          locations,
          this._wireOpts({ signal, mode: "local", via, metrics }),
        ),
      {
        collection,
        location: locations[0],
        locations,
        navigation: "direct",
        deep: false,
        reason: "direct-round",
      },
      signal,
    );

    checkRead(signal);
    // Blocks go to the caller and only the zone's owner is remembered here.
    answer.asked = locations;
    const withRows = zonesWithRows(answer.blocks);
    const redirectByLoc = this._foldRedirects(answer.redirects);
    if (answer.blocks.length > 0) out.responses.push(answer);
    const settleEmpty = (location) => {
      out.empty.push(location);
      pending.delete(location);
    };

    for (const location of locations) {
      const state = pending.get(location);
      if (!state) continue;
      const cacheKey = zoneKey(collection, location);
      state.via.add(peer.hash());

      if (withRows.has(location)) {
        this._rememberOwner(cacheKey, peer);
        pending.delete(location);
        continue;
      }

      const next = redirectByLoc.get(location);
      if (next) {
        if (state.via.has(next.hash())) {
          // A routing cycle proves no emptiness. Leave the zone unresolved
          // so callers keep their parent and retry after discovery.
          pending.delete(location);
          continue;
        }
        state.peer = next;
        this._metrics.onRedirectFollow();
        if (debugEnabled("blocks")) {
          debugLog("blocks", "direct redirect follow", {
            location,
            from: peer.hash(),
            to: next.hash(),
            toHost: `${next.ip()}|${next.port()}`,
            via: [...state.via],
          });
        }
        continue;
      }

      // Parent-key peer fallback while still requesting the original location.
      if (state.probe === ROOT) {
        settleEmpty(location);
        continue;
      }
      const nextProbe = parent(state.probe);
      if (!nextProbe) {
        settleEmpty(location);
        continue;
      }
      state.probe = nextProbe;
      state.peer = null;
    }
  } catch (error) {
    checkRead(signal);
    const status = error?.response?.status ?? null;
    if (!transientReadFailure(error)) {
      this._table.remove(peer.id());
      if (status === null) this._hintRejected.add(peer.hash());
      this._notifyPeers();
    }
    for (const location of locations) {
      const state = pending.get(location);
      if (!state) continue;
      state.via.add(peer.hash());
      state.peer = null;
    }
    if (debugEnabled("blocks")) {
      debugLog("blocks", "direct read failed", {
        peer: peer.hash(),
        status,
        locations: locations.length,
        first: locations[0],
      });
    }
  }
}

/**
 * Run one read wave for zones that are neither cached nor in flight.
 * @param {string} collection
 * @param {string[]} locations
 * @param {boolean} refresh
 * @param {{ navigation: ReadNavigation, overridesSession: boolean, metrics?: string, signal?: AbortSignal }} config
 * @returns {Promise<import("./blocks.js").RawChunk>}
 */
export function _runWave(collection, locations, refresh, config) {
  const { navigation, overridesSession, signal, metrics } = config;
  checkRead(signal);
  // A per-call override cannot merge with the session's batch.
  if (overridesSession) return this._fetchBlocks(collection, locations, refresh, { navigation, signal, metrics });
  return this._blockPool.submit(collection, locations, refresh, signal);
}
