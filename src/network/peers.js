// Who this session knows: the routing table, the ingress, the owners it has
// learned, and discovery. One table for every read and write, whatever its
// mode: a routed read leaves from the ingress, a local read from the owner.

import { Peer } from "../wire/peers.js";
import { BinarySearchTree } from "../tree/binarySearchTree.js";
import { encodeFixed, zoneKey, zoneKeyID } from "../tree/alphabet.js";
import { putLru } from "../store/lru.js";
import { debugEnabled, debugLog } from "./debug.js";

function checkId(id, what = "id") {
  if (!(id instanceof Uint8Array)) throw new Error(`${what} must be a Uint8Array`);
}

/** The routing table: peers by id in a binary trie, nearest by shared prefix. */
export class Table {
  constructor() {
    this._bst = new BinarySearchTree();
  }

  insert(id, peer) {
    checkId(id, "Peer ID");
    this._bst.insert(0, id, peer);
  }

  /** @returns {Peer | null} the peer whose id shares the longest prefix with `id` */
  nearest(id) {
    checkId(id);
    const peer = this._bst.nearest(0, id);
    return peer instanceof Peer ? peer : null;
  }

  /** @returns {boolean} true when the table is left empty */
  remove(id) {
    checkId(id);
    return this._bst.remove(0, id);
  }

  /** @returns {Peer[]} */
  peers() {
    const out = [];
    this._bst.traverse(0, new Uint8Array(64), (_index, _id, peer) => {
      if (peer instanceof Peer) out.push(peer);
    });
    return out;
  }
}

/** Shared bit prefix length, the order Table#nearest walks. */
export function commonPrefixBits(a, b) {
  const length = Math.min(a.length, b.length);
  let bits = 0;
  for (let i = 0; i < length; i++) {
    const diff = a[i] ^ b[i];
    if (diff === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(diff) - 24;
  }
  return bits;
}

export function randomBytes(length) {
  const bytes = new Uint8Array(length);
  if (globalThis.crypto?.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return bytes;
}

/** A peer of a contact: a Peer, a decoded IXN1 contact, or a `listPeers()` entry. */
function peerOf(contact) {
  if (contact instanceof Peer) return contact;
  return new Peer(
    contact.name ?? contact.hash,
    contact.ips ?? [contact.ip],
    Number(contact.port),
    contact.ip,
  );
}

const OWNERS_MAX = 4096;

export class Peers {
  /**
   * @param {{
   *   link: import("./index.js").Link,
   *   hosts: string[],
   *   seeds?: object[],
   *   discovery?: boolean,
   *   discoveryIntervalMs?: number,
   *   discoveryThinMs?: number,
   *   discoveryMax?: number,
   *   onGrow?: () => void,
   * }} options `onGrow`: the table gained peers, so zones a thinner table
   *   could not route deserve another read
   */
  constructor({
    link,
    hosts,
    seeds = [],
    discovery = true,
    discoveryIntervalMs = 30000,
    discoveryThinMs = 60000,
    discoveryMax = 64,
    onGrow = () => {},
  }) {
    this.link = link;
    this.hosts = hosts;
    this.seeds = seeds.filter(Boolean);
    this.table = new Table();
    // The session seed: the XOR-nearest peer is the ingress, so a session
    // stays on one node while the table holds it.
    this.routingKey = randomBytes(16);
    // Peers this client could not reach. Without it a node keeps naming them
    // and the ingress flaps across the whole mesh.
    this.rejected = new Set();
    // Zone key → the peer that last answered it with data: the XOR guess
    // does not learn from a redirect, the owner does.
    /** @type {Map<string, Peer>} */
    this.owners = new Map();
    this.discovery = discovery;
    this.discoveryIntervalMs = discoveryIntervalMs;
    this.discoveryThinMs = discoveryThinMs;
    this.discoveryMax = discoveryMax;
    this.discoveredAt = 0;
    this.thinDiscoveredAt = 0;
    /** @type {Promise<number> | null} */
    this.discovering = null;
    this.onGrow = onGrow;
    /** @type {null | ((peers: object[]) => void)} */
    this.onChange = null;
  }

  /** The session seed in the routing alphabet, to compare with node names. */
  routingKeyHash() {
    return encodeFixed(this.routingKey);
  }

  /** @returns {Peer | null} the peer routed reads enter through */
  ingress() {
    return this.table.nearest(this.routingKey);
  }

  /** @returns {{ hash: string, ip: string, port: number, host: string, ingress: boolean }[]} */
  list() {
    const ingress = this.ingress()?.hash() ?? null;
    return this.table.peers().map((peer) => ({
      hash: peer.hash(),
      ip: peer.ip(),
      port: peer.port(),
      host: `${peer.ip()}|${peer.port()}`,
      ingress: peer.hash() === ingress,
    }));
  }

  changed() {
    if (typeof this.onChange !== "function") return;
    try {
      this.onChange(this.list());
    } catch {
      /* a UI bridge error is not a network error */
    }
  }

  /** @returns {Set<string>} hashes in the table */
  known() {
    return new Set(this.table.peers().map((peer) => peer.hash()));
  }

  /**
   * Routes one contact into the table, unless this session failed to reach it.
   * @param {object | Peer} contact
   * @param {Set<string>} [known] hashes already in the table, updated in place
   * @returns {boolean} true when the table gained a peer
   */
  insert(contact, known) {
    if (!contact) return false;
    try {
      const peer = peerOf(contact);
      const hash = peer.hash();
      if (!hash || !peer.ip() || !(peer.port() > 0) || this.rejected.has(hash)) return false;
      const seen = known ?? this.known();
      if (seen.has(hash)) return false;
      this.table.insert(peer.id(), peer);
      seen.add(hash);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A peer that failed a call leaves the table; one that never answered is
   * refused for the rest of the session.
   */
  drop(peer, unreachable) {
    this.table.remove(peer.id());
    if (unreachable) this.rejected.add(peer.hash());
    this.changed();
  }

  /**
   * Removes a contact from the table and refuses it for the rest of the
   * session: discovery and redirects would otherwise put it straight back.
   * @returns {boolean} true when the table held it
   */
  forget(hash) {
    const name = String(hash || "").trim();
    if (!name) return false;
    this.rejected.add(name);
    let removed = false;
    for (const peer of this.table.peers()) {
      if (peer.hash() !== name) continue;
      this.table.remove(peer.id());
      removed = true;
    }
    for (const [key, owner] of this.owners) if (owner.hash() === name) this.owners.delete(key);
    if (removed) this.changed();
    return removed;
  }

  /**
   * Adopts the better ingress a node named (`X-Indexus-Ingress-*`), only when
   * it is strictly closer to the session key: the node ranks against its own
   * table, and trusting it blindly would bounce the ingress back and forth.
   */
  adoptIngress(hint) {
    if (!hint?.name || !hint.ip || !(hint.port > 0) || this.rejected.has(hint.name)) return;
    const current = this.ingress();
    if (current?.hash() === hint.name) return;
    try {
      const next = new Peer(hint.name, [hint.ip], hint.port, hint.ip);
      const closer = commonPrefixBits(next.id(), this.routingKey);
      if (current && closer <= commonPrefixBits(current.id(), this.routingKey)) return;
      this.table.insert(next.id(), next);
      this.changed();
    } catch {
      /* a malformed hint is ignored */
    }
  }

  /**
   * Folds the peers an answer named (redirects, an owner header) into the
   * table, and says which one to ask per location. Every named peer is
   * folded in, not only the ones about to be followed: a read is how a thin
   * table learns the owners it never met.
   * @param {Array<{ location: string, name: string, ip: string, port: number }>} [named]
   * @returns {Map<string, Peer>} location → peer to ask next
   */
  learn(named) {
    const byLocation = new Map();
    if (!named?.length) return byLocation;
    const byName = new Map();
    const known = this.known();
    let added = 0;
    for (const { location, name, ip, port } of named) {
      if (!location || !name || !ip || !(Number(port) > 0) || this.rejected.has(name)) continue;
      let peer = byName.get(name);
      if (!peer) {
        try {
          peer = new Peer(name, [ip], Number(port), ip);
        } catch {
          continue;
        }
        byName.set(name, peer);
        if (this.insert(peer, known)) added++;
      }
      byLocation.set(location, peer);
    }
    if (added > 0) {
      this.onGrow();
      this.changed();
      if (debugEnabled("blocks"))
        debugLog("blocks", "table learned owners from a read", { added, named: byName.size });
    }
    return byLocation;
  }

  /** Remembers who served a zone, so the next read skips the redirect. */
  rememberOwner(collection, zone, peer) {
    if (peer) putLru(this.owners, zoneKey(collection, zone), peer, OWNERS_MAX);
  }

  /**
   * The remembered owner of a zone, when the table still holds it and it is
   * not excluded.
   * @param {Set<string>} [excluded] hashes already tried
   */
  owner(collection, zone, excluded) {
    const key = zoneKey(collection, zone);
    const peer = this.owners.get(key);
    if (!peer || excluded?.has(peer.hash())) return null;
    if (this.table.nearest(peer.id())?.hash() !== peer.hash()) {
      this.owners.delete(key);
      return null;
    }
    return peer;
  }

  /** The XOR-nearest peer of `id`, skipping `excluded`. Never awaits. */
  nearest(id, excluded) {
    if (!excluded?.size) return this.table.nearest(id);
    const removed = this.table.peers().filter((peer) => excluded.has(peer.hash()));
    for (const peer of removed) this.table.remove(peer.id());
    try {
      return this.table.nearest(id);
    } finally {
      for (const peer of removed) this.table.insert(peer.id(), peer);
    }
  }

  /** The peer to ask first for a zone: its known owner, else the nearest. */
  zonePeer(collection, zone) {
    return this.owner(collection, zone) || this.table.nearest(zoneKeyID(collection, zone));
  }

  // --- Discovery

  /**
   * GET /peers?near=<session key>: the neighbors of the session key, folded
   * into the table. A node buckets the key against its own ids, so the key
   * is cut to the width of the peer asked.
   * @param {Peer | null} [from] defaults to the ingress
   * @returns {Promise<number>} peers added
   */
  async discoverNeighbors(from = null) {
    const peer = from ?? this.ingress();
    if (!peer) return 0;
    let contacts;
    try {
      const near = encodeFixed(this.routingKey, peer.hash().length);
      contacts = await this.link.call(peer, "neighbors", () =>
        this.link.api.neighbors(this.link.protocol, peer, near, this.link.options()),
      );
    } catch {
      // Discovery is opportunistic: a node that cannot answer is still a good ingress.
      return 0;
    }
    const known = this.known();
    let added = 0;
    for (const contact of contacts || []) {
      if (added >= this.discoveryMax) break;
      if (this.insert(contact, known)) added++;
    }
    if (added > 0) {
      this.onGrow();
      this.changed();
    }
    return added;
  }

  _discover() {
    this.discovering = this.discoverNeighbors()
      .catch(() => 0)
      .finally(() => {
        this.discovering = null;
      });
    return this.discovering;
  }

  /**
   * Before a local read on a thin table (fewer than two peers): neighbors
   * first, at most once per `discoveryThinMs`. On a one-node mesh the answer
   * stays empty, and asking before every read doubled the round trips.
   */
  discoverIfThin() {
    if (!this.discovery || this.table.peers().length >= 2) return Promise.resolve(0);
    if (this.discovering) return this.discovering;
    const at = Date.now();
    if (at - this.thinDiscoveredAt < this.discoveryThinMs) return Promise.resolve(0);
    this.thinDiscoveredAt = this.discoveredAt = at;
    return this._discover();
  }

  /** At most once per `discoveryIntervalMs`, without waiting for it. */
  discoverPeriodically() {
    if (!this.discovery || this.discovering) return;
    const at = Date.now();
    if (at - this.discoveredAt < this.discoveryIntervalMs) return;
    this.discoveredAt = at;
    void this._discover();
  }

  /**
   * POST /peers to every bootstrap host, after the seeds of a previous
   * session: the first read is then routable without a round trip, and a
   * session survives a bootstrap host being down. Then one introduction to
   * the mesh (discoverNeighbors), when `neighbors` (by default `discovery`).
   * @returns {Promise<number>} peers the neighbors step added
   */
  async discoverPeers({ neighbors = this.discovery } = {}) {
    const known = this.known();
    let seeded = 0;
    for (const contact of this.seeds) if (this.insert(contact, known)) seeded++;
    if (seeded > 0) this.changed();

    const answered = await Promise.all(
      this.hosts.map((host) => {
        const [ip, port] = host.split("|");
        const ping = () => this.link.api.ping(this.link.protocol, ip, port, this.link.options());
        return this.link
          .call(null, "ping", ping, { host, ip, port: Number(port) })
          .catch(() => {
            console.warn(`Failed to add bootstrap peer with host ${host}.`);
            return null;
          });
      }),
    );
    const peers = answered.filter(Boolean);
    if (peers.length === 0 && seeded === 0) {
      console.error("Error initializing peers: no bootstrap host answered.");
      return 0;
    }
    if (peers.length === 0)
      console.warn(`No bootstrap host answered; routing on ${seeded} restored peers.`);
    const refreshed = this.known();
    for (const peer of peers) this.insert(peer, refreshed);
    this.changed();
    if (!neighbors) return 0;
    this.discoveredAt = Date.now();
    return this.discoverNeighbors();
  }
}
