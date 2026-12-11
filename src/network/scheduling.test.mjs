/**
 * Every peer call takes a slot of the one scheduler: otherwise Promise.all
 * across peers ignores Network.concurrency and the browser opens unbounded
 * sockets.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { Network } from "./index.js";
import { Peer } from "../wire/peers.js";
import { Zone } from "../tree/zone.js";
import { withBlocks } from "./stub.testkit.mjs";

const NODE = "AAAAAAAAAAAAAAAA";
const HOST = "127.0.0.1|21000";

test("block reads respect the scheduler's concurrency", async () => {
  let inFlight = 0;
  let peak = 0;
  const api = {
    async ping(_protocol, ip, port) {
      return new Peer(NODE, [ip], Number(port), ip);
    },
    async readBlocks(_protocol, _peer, collection, locations) {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 30));
      inFlight -= 1;
      return {
        elements: (locations || []).map((loc) => new Zone(collection, `${loc}0`, 1, [1])),
        redirects: [],
        ingress: null,
      };
    },
  };

  const poolLimit = 3;
  const net = new Network({
    api: withBlocks(api),
    hosts: [HOST],
    concurrency: poolLimit,
    mode: "local",
    discovery: false,
    freshMaxAge: 0,
    // One zone per request, every request at once: only the scheduler bounds them.
    maxZones: 1,
    maxParallel: 12,
  });
  await net.whenReady();

  // Collection id must be peer-id width (16 chars → 12-byte XOR keys) or
  // the nearest peer is null and the round never hits the wire.
  const collection = "demoCollection00";
  // Distinct wire rounds: different zones, no cache reuse.
  const jobs = [];
  for (let i = 0; i < 12; i++) {
    jobs.push(net.readZone(collection, `z${i}`, { mode: "fresh", maxAge: 0 }));
  }
  await Promise.all(jobs);

  assert.ok(peak > 1, `expected parallel block reads (peak ${peak})`);
  assert.ok(peak <= poolLimit, `block reads peak ${peak} exceeded concurrency ${poolLimit}`);
});

test("peerUrl gateway keeps one browser origin and encodes peer IP", async () => {
  const { peerUrl } = await import("../api/transport.js");
  assert.equal(
    peerUrl("http", "10.0.0.1", 21014, "/blocks", "http://127.0.0.1:5173/api/p2p"),
    "http://127.0.0.1:5173/api/p2p/10.0.0.1/21014/blocks",
  );
  assert.equal(
    peerUrl("http", "51.44.108.166", 21000, "/blocks", "http://127.0.0.1:3847/api/p2p"),
    "http://127.0.0.1:3847/api/p2p/51.44.108.166/21000/blocks",
  );
  assert.equal(
    peerUrl("https", "10.0.0.1", 21014, "/blocks", null),
    "https://10.0.0.1:21014/blocks",
  );
});

test("content body consumers retain their slot until preparation ends", async () => {
  let active = 0,
    peak = 0;
  const api = {
    async ping(_p, ip, port) {
      return new Peer(NODE, [ip], Number(port), ip);
    },
    async readContent(_p, _peer, _c, { consume }) {
      active++;
      peak = Math.max(peak, active);
      try {
        return await consume(new Response(new Uint8Array([1])));
      } finally {
        active--;
      }
    },
  };
  const net = new Network({
    api: withBlocks(api),
    hosts: [HOST],
    concurrency: 2,
    mode: "local",
    discovery: false,
  });
  await net.whenReady();
  await Promise.all(
    Array.from({ length: 8 }, () =>
      net.readContent("demoCollection00", NODE, {
        consume: async (r) => {
          await r.arrayBuffer();
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { value: true, bytes: 1 };
        },
      }),
    ),
  );
  assert.equal(peak, 2);
  assert.equal(active, 0);
});

test("large batches respect the core's zone budget even with an oversized configuration", async () => {
  const sizes = [];
  const api = {
    async ping(_protocol, ip, port) {
      return new Peer(NODE, [ip], Number(port), ip);
    },
    async readBlocks(_protocol, _peer, collection, locations) {
      sizes.push(locations.length);
      return {
        elements: locations.map((location) => new Zone(collection, location + "0", 1, [1])),
        redirects: [],
      };
    },
  };
  const net = new Network({
    api: withBlocks(api),
    hosts: [HOST],
    concurrency: 4,
    maxZones: 100000,
    discovery: false,
    mode: "routed",
  });
  await net.whenReady();
  const locations = Array.from({ length: 2050 }, (_, i) => i.toString(36).padStart(3, "0"));
  const result = await Promise.all(locations.map((zone) => net.readZone("collection", zone)));
  assert.equal(result.filter(Boolean).length, locations.length);
  assert.equal(
    sizes.reduce((sum, n) => sum + n, 0),
    locations.length,
  );
  assert.ok(sizes.every((n) => n <= 1024));
  assert.equal(sizes.length, 3);
});
