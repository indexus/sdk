/**
 * A zone no peer could answer is unresolved, never empty: it is not cached,
 * so that a table that grew answers it later.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { Network } from "./index.js";
import { Peer } from "../wire/peers.js";
import { Zone } from "../tree/zone.js";
import { withBlocks } from "./stub.testkit.mjs";
import { ZoneCache } from "./cache.js";

const BOOT = "AAAAAAAAAAAAAAAA";
const OWNER = "BBBBBBBBBBBBBBBB";
const HOST = "127.0.0.1|21000";
const COLLECTION = "demoCollection00";
const ZONE = "zzzz";
const KEY = ZoneCache.key(COLLECTION, ZONE, "f32");

test("a local read on an empty table leaves its zone unresolved and uncached", async () => {
  const calls = { sets: 0 };
  let bootstrap = true;

  const api = {
    async ping(_protocol, ip, port) {
      if (!bootstrap) throw Object.assign(new Error("down"), { code: "ERR_NETWORK" });
      return new Peer(BOOT, [ip], Number(port), ip);
    },
    async neighbors() {
      return [];
    },
    async readBlocks(_protocol, peer, _collection, locations) {
      calls.sets += 1;
      if (peer.hash() !== OWNER) {
        return { elements: [], redirects: [], ingress: null };
      }
      return {
        elements: locations.map((location) => new Zone(COLLECTION, `${location}0`, 1, [1])),
        redirects: [],
        ingress: null,
      };
    },
  };

  const net = new Network({
    api: withBlocks(api),
    hosts: [HOST],
    concurrency: 4,
    mode: "local",
    discovery: false,
    freshMaxAge: 0,
  });
  await net.whenReady();

  // Empty the peer table — classic incomplete-table soft miss.
  // The bootstrap host goes down and leaves the table.
  bootstrap = false;
  for (const peer of net.peers.table.peers()) net.peers.table.remove(peer.id());
  assert.equal(net.listPeers().length, 0);

  const cold = await net.readBlocks(COLLECTION, [ZONE]);
  assert.deepEqual(cold.unresolved, [ZONE]);
  assert.equal((await net.readZones(COLLECTION, [ZONE])).has(ZONE), false, "unknown, not empty");
  assert.equal(net.stats().cacheZones, 0, "an unresolved zone is not cached");

  // Peer table grows (owner appears).
  net.peers.insert(new Peer(OWNER, ["127.0.0.1"], 21001, "127.0.0.1"));

  const warm = await net.readZones(COLLECTION, [ZONE]);
  assert.equal(warm.get(ZONE)?.length, 1, "retry after peers appear succeeds");
  assert.ok(calls.sets >= 1, "owner was dialled");
});

test("a non-empty cached zone is not erased by a later empty wire answer", async () => {
  const api = {
    async ping(_protocol, ip, port) {
      return new Peer(BOOT, [ip], Number(port), ip);
    },
    async neighbors() {
      return [];
    },
    async readBlocks(_protocol, _peer, _collection, locations) {
      return {
        elements: locations.map((location) => new Zone(COLLECTION, `${location}0`, 3, [3])),
        redirects: [],
        ingress: null,
      };
    },
  };

  const net = new Network({
    api: withBlocks(api),
    hosts: [HOST],
    concurrency: 4,
    mode: "local",
    discovery: false,
    freshMaxAge: 0,
  });
  await net.whenReady();

  const warm = await net.readZones(COLLECTION, [ZONE]);
  assert.equal(warm.get(ZONE)?.length, 1);
  const cache = net.reads.cache;
  assert.ok(cache.get(KEY)?.answer);

  // A later answer without rows for the zone.
  cache.put(KEY, null, Date.now());
  assert.ok(cache.get(KEY)?.answer, "the rows stay");

  // An explicit wipe still works.
  net.clearCache();
  assert.equal(cache.get(KEY), undefined);
});

test("a table that grows forgets the zones read empty", async () => {
  const api = {
    async ping(_protocol, ip, port) {
      return new Peer(BOOT, [ip], Number(port), ip);
    },
    async neighbors() {
      return [new Peer(OWNER, ["127.0.0.1"], 21001, "127.0.0.1")];
    },
    async readBlocks() {
      return { elements: [], redirects: [], ingress: null };
    },
  };

  const net = new Network({
    api: withBlocks(api),
    hosts: [HOST],
    concurrency: 4,
    mode: "local",
    discovery: false,
    freshMaxAge: 0,
  });
  await net.whenReady();

  await net.readZones(COLLECTION, ["orphan"]);
  const key = ZoneCache.key(COLLECTION, "orphan", "f32");
  assert.equal(net.reads.cache.get(key)?.answer, null, "read empty");

  const added = await net.discoverPeers();
  assert.ok(added >= 1, `owner folded into the table (added=${added})`);
  assert.equal(net.reads.cache.get(key), undefined, "the empty zone is forgotten");
});

for (const mode of ["local", "routed"]) {
  for (const failure of [
    { response: { status: 503 } },
    { response: { status: 429 } },
    { code: "ECONNABORTED" },
  ]) {
    test(`${mode} retains a healthy owner after transient ${failure.code || failure.response.status}`, async () => {
      let unavailable = true;
      const api = {
        async ping(_protocol, ip, port) {
          return new Peer(BOOT, [ip], Number(port), ip);
        },
        async neighbors() {
          return [];
        },
        async readBlocks(_protocol, _peer, _collection, locations) {
          if (unavailable) throw Object.assign(new Error("temporarily busy"), failure);
          return {
            elements: locations.map((location) => new Zone(COLLECTION, location + "0", 7, [70])),
            redirects: [],
          };
        },
      };
      const net = new Network({
        api: withBlocks(api),
        hosts: [HOST],
        concurrency: 4,
        mode,
        discovery: false,
      });
      await net.whenReady();
      // A routed read fails; a local one leaves the zone unresolved.
      const first = await net.readZones(COLLECTION, [ZONE]).catch(() => null);
      assert.equal(mode === "routed" ? first : first.has(ZONE), mode === "routed" ? null : false);
      assert.equal(net.listPeers().length, 1);
      assert.equal(net.peers.rejected.has(BOOT), false);
      assert.equal(net.reads.cache.get(KEY), undefined);
      unavailable = false;
      assert.equal((await net.readZones(COLLECTION, [ZONE])).get(ZONE)[0].count(), 7);
    });
  }
}
