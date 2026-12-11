/**
 * The zone cache of a session: single-flight per zone, and the `freshMaxAge`
 * floor that keeps a repeating repair walk off the wire.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { Network } from "./index.js";
import { Peer } from "../wire/peers.js";
import { Zone } from "../tree/zone.js";
import { withBlocks } from "./stub.testkit.mjs";

const NODE_A = "AAAAAAAAAAAAAAAA";
const HOST = "127.0.0.1|21000";
const COLLECTION = "demoCollection00";

/**
 * @param {{ gate?: () => Promise<void> }} [options] — `gate` blocks every
 *   `/blocks` answer, so a second caller arrives while the first is on the wire.
 */
function stubApi({ gate } = {}) {
  const requests = [];
  return {
    requests,
    async ping(_protocol, ip, port) {
      return new Peer(NODE_A, [ip], Number(port), ip);
    },
    async readBlocks(_protocol, _peer, collection, locations) {
      requests.push([...locations]);
      if (gate) await gate();
      const elements = locations.map(
        (location) => new Zone(collection, `${location}X`, 1, [1]),
      );
      return { elements, redirects: [], ingress: null };
    },
  };
}

async function connected(api, options = {}) {
  const net = new Network({ api: withBlocks(api), hosts: [HOST], concurrency: 4, ...options });
  await net.whenReady();
  return net;
}

/** Yield the macrotask queue so two reads cannot land in one coalesce wave. */
function nextTick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("a zone already on the wire is joined, not requested twice", async () => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const api = stubApi({ gate: () => held });
  const net = await connected(api);
  const setsRequests = () => api.requests.filter((r) => r.includes("aa"));

  const first = net.readZones(COLLECTION, ["aa"]);
  await nextTick();
  const second = net.readZones(COLLECTION, ["aa"]);
  release();

  const [a, b] = await Promise.all([first, second]);
  assert.equal(setsRequests().length, 1);
  assert.deepEqual(
    a.get("aa").map((c) => c.hash()),
    ["aaX"],
  );
  assert.deepEqual(
    b.get("aa").map((c) => c.hash()),
    ["aaX"],
  );
});

test("a fresh read reuses an answer younger than freshMaxAge", async () => {
  const api = stubApi();
  const net = await connected(api);
  await net.readZones(COLLECTION, ["aa"]);
  const before = api.requests.length;

  await net.readZones(COLLECTION, ["aa"], { mode: "fresh" });
  assert.equal(api.requests.length, before);
});

test("freshMaxAge=0 sends every fresh read", async () => {
  const api = stubApi();
  const net = await connected(api, { freshMaxAge: 0 });
  await net.readZones(COLLECTION, ["aa"]);
  const before = api.requests.length;

  await net.readZones(COLLECTION, ["aa"], { mode: "fresh" });
  assert.equal(api.requests.length, before + 1);
});

test("maxAge 0 sends a fresh read whatever the floor", async () => {
  const api = stubApi();
  const net = await connected(api);
  await net.readZones(COLLECTION, ["aa"]);
  const before = api.requests.length;

  await net.readZones(COLLECTION, ["aa"], { mode: "fresh", maxAge: 0 });
  assert.equal(api.requests.length, before + 1);
  await net.readZones(COLLECTION, ["aa"]);
  assert.equal(api.requests.length, before + 1, "and its answer serves the next reads");
});

test("a write or a delete puts its zone and every zone above it back on the wire", async () => {
  const api = stubApi();
  const written = [];
  api.writeRecords = async (_protocol, _peer, collection, records) => {
    written.push(...records.map((r) => ({ collection, ...r })));
    return { applied: records.length, owner: null };
  };
  const net = await connected(api);
  const zones = ["@", "a", "ab", "abc", "b"];
  await net.readZones(COLLECTION, zones);
  const asked = (zone) => api.requests.filter((r) => r.includes(zone)).length;
  assert.deepEqual(zones.map(asked), [1, 1, 1, 1, 1]);

  await net.writeRecords(COLLECTION, [{ location: "abc", id: "r1", metrics: [1] }]);
  await net.readZones(COLLECTION, zones);
  assert.deepEqual(
    zones.map(asked),
    [2, 2, 2, 2, 1],
    "the written path is read again, its sibling is not",
  );

  await net.writeRecords(COLLECTION, [{ location: "ab", id: "r1", delete: true }]);
  await net.readZones(COLLECTION, zones);
  assert.deepEqual(
    zones.map(asked),
    [3, 3, 3, 2, 1],
    "a delete forgets its zone and its ancestors only",
  );
  assert.deepEqual(
    written.map(({ location, id, delete: remove, requestId }) => [location, id, remove === true, requestId.length > 0]),
    [
      ["abc", "r1", false, true],
      ["ab", "r1", true, true],
    ],
    "one IXRB write each, a delete flagged, every record with a request id",
  );
});
