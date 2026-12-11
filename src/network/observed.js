// Reads addressed to explicit peers, and what is built on them: a
// collection as the given peers observe it (readObservedCollection), and a
// cut of subtrees compared on one peer (refreshObservedCut). An observation
// is never proof of coverage: a peer only says what it holds.

import {
  checkLocation,
  checkName,
  isDirectChild,
  ROUTING_ALPHABET,
  ROOT,
} from "../tree/alphabet.js";
import { checkRead, peerUrl } from "../api/transport.js";
import { MAX_CONTENT_RECORDS } from "../api/limits.js";
import { mapBounded } from "./scheduler.js";

function appendPair(pairs, known, peer, location) {
  if (typeof peer !== "string" || !peer) throw new TypeError("Expected an explicit peer ID");
  checkLocation(location);
  const key = JSON.stringify([peer, location]);
  if (!known.has(key)) {
    known.add(key);
    pairs.push({ peer, location });
  }
}

/**
 * One best-effort breadth-first pass over the children peers observe. The
 * caller owns the peer IDs, routing decisions and I/O: `observe` answers the
 * child locations one peer holds (readLocalChildren), never a complete list.
 * The returned state can be serialized after any batch.
 */
export async function walkLocalChildren(
  { collection, pending, visited = [] },
  { maxRequests, concurrency = 1, signal, observe, peersForChild = (peer) => [peer] },
) {
  checkName(collection);
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 0)
    throw new RangeError("Expected a nonnegative request budget");
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new RangeError("Expected a positive integer concurrency");
  if (!Array.isArray(pending) || !Array.isArray(visited))
    throw new TypeError("Expected pending and visited peer/location pairs");
  if (typeof observe !== "function" || typeof peersForChild !== "function")
    throw new TypeError("Expected child observation and peer selection functions");

  const known = new Set();
  const done = [],
    queue = [],
    observations = [];
  for (const { peer, location } of visited) appendPair(done, known, peer, location);
  for (const { peer, location } of pending) appendPair(queue, known, peer, location);
  let head = 0,
    attempts = 0,
    error = null;
  function commit(response) {
    const { peer, location } = queue[head];
    if (!Array.isArray(response) || response.length > ROUTING_ALPHABET.length)
      throw new Error("Expected an observation of direct children");
    const children = [...response];
    if (new Set(children).size !== children.length) throw new Error("Duplicate child address");
    const additions = [];
    for (const child of children) {
      checkLocation(child);
      if (!isDirectChild(location, child)) throw new Error("Expected a direct child address");
      const peers = peersForChild(peer, location, child);
      if (!Array.isArray(peers)) throw new TypeError("Expected an array of peer IDs");
      for (const id of peers) {
        if (typeof id !== "string" || !id) throw new TypeError("Expected a peer ID");
        additions.push({ peer: id, location: child });
      }
    }
    // All routing decisions must succeed before this pair is consumed.
    for (const item of additions) appendPair(queue, known, item.peer, item.location);
    observations.push({ peer, location, children });
    done.push(queue[head++]);
  }

  try {
    checkRead(signal);
    while (head < queue.length && attempts < maxRequests) {
      // Snapshot this frontier before routing adds children. Each wave drains
      // before another starts; only an uninterrupted BFS prefix is committed.
      const size = Math.min(concurrency, queue.length - head, maxRequests - attempts);
      const requests = [];
      for (let i = 0; i < size; i++) {
        try {
          checkRead(signal);
          const { peer, location } = queue[head + i];
          attempts++;
          requests.push(
            signal === undefined
              ? observe(peer, collection, location)
              : observe(peer, collection, location, { signal }),
          );
        } catch (cause) {
          requests.push(Promise.reject(cause));
          break;
        }
      }
      for (const result of await Promise.allSettled(requests)) {
        if (result.status === "rejected") throw result.reason;
        checkRead(signal);
        commit(result.value);
      }
    }
  } catch (cause) {
    error = cause ?? new Error("Child observation failed", { cause });
  }
  return {
    state: { collection, pending: queue.slice(head), visited: done },
    observations,
    attempts,
    error,
  };
}

const UNKNOWN = Object.freeze({ fingerprint: null, guard: null });

// Only a token returned by this module can carry a trusted in-process baseline.
const baselines = new WeakMap();

function cutTree(locations) {
  if (!Array.isArray(locations) || !locations.length)
    throw new TypeError("Expected a nonempty fixed cut");
  const root = { location: ROOT, children: new Map() };
  for (const location of locations) {
    checkLocation(location);
    let node = root;
    for (let i = 1; location !== ROOT && i <= location.length; i++) {
      if (node.leaf) throw new RangeError("Overlapping cut locations");
      const prefix = location.slice(0, i);
      if (!node.children.has(prefix))
        node.children.set(prefix, { location: prefix, children: new Map() });
      node = node.children.get(prefix);
    }
    if (node.leaf || node.children.size) throw new RangeError("Overlapping cut locations");
    node.leaf = true;
  }
  let start = root;
  while (start.children.size === 1) start = start.children.values().next().value;
  return start;
}

/**
 * refreshObservedCut: compares disjoint subtrees (a cut) on one peer with their fingerprints,
 * against the baseline of a previous comparison, and loads the leaves that
 * changed. Values returned by `load` are staged: the caller publishes them
 * only after this promise resolves, and only when `accepted`.
 * @param {string} collection
 * @param {string[]} locations the cut
 * @param {{
 *   peer: import("../wire/peers.js").Peer,
 *   baseline?: object | null,
 *   maxRequests?: number,
 *   concurrency?: number,
 *   view?: string,
 *   load?: (location: string, options: { signal?: AbortSignal }) => Promise<any>,
 *   reload?: string[],
 *   signal?: AbortSignal,
 * }} options `view` names the caller's view of the cut (one baseline per
 *   view); `reload`: the leaves to load, all of them by default
 */
async function refreshCut(
  observed,
  collection,
  locations,
  {
    peer,
    baseline = null,
    maxRequests = 256,
    concurrency = 4,
    view = "default",
    load,
    reload,
    signal,
  } = {},
) {
  const options = { signal };
  checkName(collection);
  if (
    !Number.isSafeInteger(maxRequests) ||
    maxRequests < 1 ||
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1
  )
    throw new RangeError("Expected positive request and concurrency budgets");
  if (load !== undefined && typeof load !== "function")
    throw new TypeError("Expected a load function");
  if (typeof view !== "string" || !view) throw new TypeError("Expected a nonempty view");
  const root = cutTree(locations);
  const cut = Array.from(locations).sort();
  const cutSet = new Set(cut);
  let targets = cutSet;
  if (reload !== undefined) {
    if (!Array.isArray(reload) || (!load && reload.length))
      throw new TypeError("Expected reload locations and a loader");
    targets = new Set(reload);
    if (targets.size !== reload.length || reload.some((location) => !cutSet.has(location)))
      throw new RangeError("Reload locations must be unique members of the cut");
  }
  const refreshData = Boolean(load && targets.size);
  const scope = JSON.stringify([
    peerUrl(observed.link.protocol, peer.ip(), peer.port(), "/", observed.link.gateway),
    peer.hash?.() ?? null,
    collection,
    view,
    cut,
  ]);
  const previous = baseline === null ? null : baselines.get(baseline);
  if (baseline !== null && previous?.scope !== scope)
    throw new TypeError("Baseline belongs to another peer, collection, view or cut");
  const next = new Map(previous?.entries);
  const states = new Map(),
    loads = new Map(),
    changedAncestors = [],
    unknownAncestors = [];
  let requests = 0;
  function charge() {
    checkRead(options.signal);
    if (requests >= maxRequests) throw new RangeError("Refresh request budget exhausted");
    requests++;
  }
  // A peer without an observation of a node leaves it unknown.
  const probe = async (node) => {
    charge();
    return (
      (await observed.readLocalFingerprint(collection, node.location, { peer, signal })) ?? UNKNOWN
    );
  };
  // Each worker issues one call. mapBounded stops dispatch and drains on failure.
  const pool = (nodes, work) => mapBounded(concurrency, nodes, work, { signal });
  function markUnchanged(node) {
    if (node.leaf) states.set(node.location, "unchanged");
    else for (const child of node.children.values()) markUnchanged(child);
  }

  const visited = [];
  let frontier = [root];
  while (frontier.length) {
    const expanded = await pool(frontier, async (node) => {
      node.before = await probe(node);
      const { fingerprint, guard } = node.before;
      const prior = previous?.entries.get(node.location);
      const known = fingerprint !== null && guard !== null;
      const same = known && prior?.fingerprint === fingerprint;
      if (same && (!refreshData || prior.ready)) {
        node.reused = true;
        markUnchanged(node);
        return [];
      }
      if (node.leaf) {
        node.deferred = refreshData && !targets.has(node.location);
        node.same = same;
        states.set(
          node.location,
          !known ? "unknown" : !prior ? "initial" : same ? "unchanged" : "changed",
        );
        return [];
      }
      if (!known) unknownAncestors.push(node.location);
      else if (prior && !same) changedAncestors.push(node.location);
      return [...node.children.values()];
    });
    visited.push(...frontier);
    frontier = expanded.flat();
  }
  let accepted = false;
  // A comparison on an existing baseline never acknowledges dirty data.
  if (refreshData || !previous) {
    if (refreshData) {
      await pool(
        visited.filter((n) => n.leaf && !n.reused && !n.deferred),
        async (node) => {
          charge();
          const value = await load(node.location, { signal: options.signal });
          loads.set(node.location, { location: node.location, value, verified: false });
        },
      );
    }
    const validate = visited.filter(
      (n) =>
        !n.reused &&
        !n.deferred &&
        (!n.leaf || refreshData) &&
        n.before.guard !== null &&
        n.before.fingerprint !== null,
    );
    await pool(validate, async (node) => {
      node.after = await probe(node);
    });
    // Certify descendants before their ancestors. A parent shortcut represents
    // one guarded local view of every cut entry it can skip, including loads.
    for (const node of visited.reverse()) {
      if (node.reused) continue;
      if (node.deferred) {
        // Keep the last acknowledged leaf. Its current ancestors may only
        // become shortcuts when the stored leaf still describes this view.
        node.unacknowledged = !node.same;
        continue;
      }
      // A leaf fingerprint is already a single observation. Only loads and
      // compound ancestor baselines need corroboration across multiple reads.
      const stable =
        node.before.guard !== null &&
        node.before.fingerprint !== null &&
        ((node.leaf && !refreshData) ||
          (node.after?.guard === node.before.guard &&
            node.after.fingerprint === node.before.fingerprint));
      const children = [...node.children.values()];
      node.unacknowledged = children.some((child) => child.unacknowledged);
      const uncertain =
        !stable ||
        children.some(
          (child) =>
            child.before.guard !== node.before.guard ||
            (!child.unacknowledged && !next.has(child.location)),
        );
      if (node.unacknowledged || uncertain) {
        next.delete(node.location);
        if (uncertain) {
          if (node.leaf) states.set(node.location, "unknown");
          else if (!unknownAncestors.includes(node.location)) unknownAncestors.push(node.location);
        }
        continue;
      }
      if (node.leaf && refreshData) loads.get(node.location).verified = true;
      const ready = node.leaf
        ? refreshData
        : [...node.children.values()].every((c) => next.get(c.location).ready);
      next.set(node.location, { fingerprint: node.before.fingerprint, ready });
    }
    // A caller must be able to keep its previous data and baseline together.
    // If any loaded leaf raced or had no evidence, publish none of the batch.
    if (refreshData && [...loads.values()].some((entry) => !entry.verified)) {
      for (const entry of loads.values()) entry.verified = false;
    } else {
      accepted = true;
      baseline = Object.freeze({});
      baselines.set(baseline, { scope, entries: next });
    }
  }
  checkRead(options.signal);
  const result = {
    baseline,
    accepted,
    total: cut.length,
    requests,
    changed: [],
    unchanged: [],
    initial: [],
    unknown: [],
    changedAncestors: changedAncestors.sort(),
    unknownAncestors: unknownAncestors.sort(),
    deferred: visited
      .filter((n) => n.deferred)
      .map((n) => n.location)
      .sort(),
    loads: [],
  };
  for (const location of cut) {
    result[states.get(location)].push(location);
    if (loads.has(location)) result.loads.push(loads.get(location));
  }
  result.changedFraction = result.changed.length / result.total;
  return result;
}

export class Observed {
  /** @param {{ link: import("./index.js").Link }} options */
  constructor({ link }) {
    this.link = link;
  }

  /**
   * GET /children on `peer`: the child locations of `zone` it holds, a hint,
   * never a complete list.
   * @param {{ peer: import("../wire/peers.js").Peer, signal?: AbortSignal }} options
   * @returns {Promise<string[]>}
   */
  readLocalChildren(collection, zone, { peer, signal } = {}) {
    return this.link.call(
      peer,
      "readLocalChildren",
      () =>
        this.link.api.readLocalChildren(
          this.link.protocol,
          peer,
          collection,
          zone,
          this.link.options({ signal }),
        ),
      { collection, location: zone },
      signal,
    );
  }

  /**
   * GET /fingerprint on `peer`: the fingerprint of the subtree of `zone` it
   * holds, or null when it has no observation.
   * @param {{ peer: import("../wire/peers.js").Peer, signal?: AbortSignal }} options
   */
  readLocalFingerprint(collection, zone, { peer, signal } = {}) {
    return this.link.call(
      peer,
      "readLocalFingerprint",
      () =>
        this.link.api.readLocalFingerprint(
          this.link.protocol,
          peer,
          collection,
          zone,
          this.link.options({ signal }),
        ),
      { collection, location: zone },
      signal,
    );
  }

  /**
   * Every record the given peers reveal: their children from the root down
   * (walkLocalChildren), then the records stored at each location found,
   * asked of the peer that revealed it first, then of the others on a 409.
   * A completed pass covers the addresses those peers revealed during the
   * pass, including records on interior zones; it is never proof of coverage.
   * @param {string} collection
   * @param {{
   *   peers: import("../wire/peers.js").Peer[],
   *   maxRequests: number,
   *   concurrency?: number,
   *   limit?: number,
   *   signal?: AbortSignal,
   * }} options `limit`: records per location
   * @returns {Promise<{ records: object[], requests: number }>}
   */
  async readObservedCollection(
    collection,
    { peers, maxRequests, concurrency = 4, limit = MAX_CONTENT_RECORDS, signal } = {},
  ) {
    if (!Array.isArray(peers) || peers.length === 0)
      throw new TypeError("Expected at least one peer");
    if (
      !Number.isSafeInteger(maxRequests) ||
      maxRequests < 1 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_CONTENT_RECORDS
    )
      throw new RangeError("Invalid collection read budget");
    if (!Number.isSafeInteger(concurrency) || concurrency < 1)
      throw new RangeError("Expected a positive integer concurrency");

    let requests = 0;
    const charge = () => {
      checkRead(signal);
      if (requests >= maxRequests) throw new RangeError("Collection request budget exhausted");
      requests++;
    };
    const roots = Array.from(peers, (_, i) => ({ peer: String(i), location: ROOT }));
    const pass = await walkLocalChildren(
      { collection, pending: roots },
      {
        maxRequests,
        concurrency,
        signal,
        observe: (index, name, location) => {
          charge();
          return this.readLocalChildren(name, location, { peer: peers[index], signal });
        },
      },
    );
    if (pass.error) throw pass.error;
    if (pass.state.pending.length) throw new RangeError("Collection request budget exhausted");

    const locations = new Map();
    for (const { peer, location } of pass.observations) {
      if (!locations.has(location)) locations.set(location, Number(peer));
    }
    // mapBounded keeps the input order and drains started reads on failure;
    // a worker draining a 409 must also stop before starting another call.
    let failed = false;
    const chunks = await mapBounded(
      concurrency,
      [...locations],
      async ([location, first]) => {
        for (let offset = 0; offset < peers.length; offset++) {
          const peer = peers[(first + offset) % peers.length];
          if (failed) return;
          charge();
          try {
            return await this.link.call(
              peer,
              "readRecords",
              () =>
                this.link.api.readRecords(
                  this.link.protocol,
                  peer,
                  collection,
                  location,
                  this.link.options({ mode: "local", limit, signal }),
                ),
              { collection, location, mode: "local" },
              signal,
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
    checkRead(signal);
    return { records: chunks.flat(), requests };
  }

  /** See refreshCut. */
  refreshObservedCut(collection, locations, options) {
    return refreshCut(this, collection, locations, options);
  }
}
