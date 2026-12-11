/**
 * The read modes of the core (read-modes.md) over one `/blocks` engine: a
 * session reads routed or local, and any read can ask for fresh.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { Network } from "./index.js";
import { Peer } from "../wire/peers.js";
import { Zone } from "../tree/zone.js";
import { withBlocks } from "./stub.testkit.mjs";

const NODE_A = "AAAAAAAAAAAAAAAA";
const NODE_B = "BBBBBBBBBBBBBBBB";
const HOST = "127.0.0.1|21000";
/** 16-char collection so zoneKeyID matches peer id width. */
const COLLECTION = "demoCollection00";

function stubApi({ childrenByLocation = {}, redirectsByPeer = {} } = {}) {
  const requests = [];
  return {
    requests,
    async ping(_protocol, ip, port) {
      return new Peer(NODE_A, [ip], Number(port), ip);
    },
    async readBlocks(_protocol, peer, collection, locations, options = {}) {
      requests.push({
        peer: peer.hash(),
        locations: [...locations],
        mode: options.mode,
        routingKey: options.routingKey instanceof Uint8Array,
      });

      const elements = [];
      const redirects = [];
      const peerRedirects = redirectsByPeer[peer.hash()] || {};
      for (const location of locations) {
        const kids =
          childrenByLocation[`${peer.hash()}:${location}`] ?? childrenByLocation[location] ?? [];
        for (const child of kids) {
          elements.push(new Zone(collection, child, 1, [1]));
        }
        const redirect = peerRedirects[location];
        if (redirect) redirects.push({ location, ...redirect });
      }
      return { elements, redirects, ingress: null };
    },
  };
}

async function connected(api, options = {}) {
  const net = new Network({ api: withBlocks(api), hosts: [HOST], concurrency: 4, ...options });
  await net.whenReady();
  return net;
}

test("the default mode is routed, through the ingress, with the routing key", async () => {
  const api = stubApi({ childrenByLocation: { aa: ["aaX"] } });
  const net = await connected(api);
  assert.equal(net.mode, "routed");
  await net.readZones(COLLECTION, ["aa"]);
  assert.equal(api.requests[0].mode, undefined);
  assert.equal(api.requests[0].routingKey, true);
});

test("a local session reads mode=local and follows redirects", async () => {
  const api = stubApi({
    childrenByLocation: {
      [`${NODE_B}:aa`]: ["aaX"],
    },
    redirectsByPeer: {
      [NODE_A]: {
        aa: { name: NODE_B, ip: "10.0.0.2", port: 21002 },
      },
    },
  });
  const net = await connected(api, { mode: "local" });
  // Seed the owner so redirect insert is not the only path.
  net.peers.insert(new Peer(NODE_B, ["10.0.0.2"], 21002, "10.0.0.2"));

  const map = await net.readZones(COLLECTION, ["aa"]);
  assert.deepEqual(
    map.get("aa").map((c) => c.hash()),
    ["aaX"],
  );
  assert.ok(api.requests.every((r) => r.mode === "local"));
  assert.ok(api.requests.some((r) => r.peer === NODE_B));
});

test("a fresh read of a local session asks the owner again with mode=local", async () => {
  const api = stubApi({ childrenByLocation: { aa: ["aaX"] } });
  const net = await connected(api, { mode: "local" });
  await net.readZones(COLLECTION, ["aa"]);
  await net.readZones(COLLECTION, ["aa"], { mode: "fresh", maxAge: 0 });
  assert.equal(api.requests.length, 2);
  assert.ok(api.requests.every((request) => request.mode === "local"));
});

test("a per-read mode: local on a routed session, fresh sent as such", async () => {
  const api = stubApi({ childrenByLocation: { aa: ["aaX"] } });
  const net = await connected(api);
  await net.readZones(COLLECTION, ["aa"], { mode: "local" });
  await net.readZones(COLLECTION, ["aa"], { mode: "fresh", maxAge: 0 });
  assert.deepEqual(
    api.requests.map((r) => r.mode),
    ["local", "fresh"],
  );
  await assert.rejects(net.readZones(COLLECTION, ["aa"], { mode: "deep" }), /mode/);
});

test("local record reads follow the owner a 409 names and remember it", async () => {
  const api = stubApi();
  const calls = [];
  api.readRecords = async (_protocol, peer, _collection, location, options) => {
    assert.equal(options.mode, "local");
    calls.push(peer.hash());
    if (peer.hash() === NODE_A) {
      const owner = { name: NODE_B, ip: "10.0.0.2", port: 21002 };
      throw Object.assign(new Error("not owner"), { response: { status: 409, owner } });
    }
    return [{ location, id: "one", metrics: [] }];
  };
  const net = await connected(api, { mode: "local" });
  assert.equal((await net.readRecords(COLLECTION, "aa", { mode: "local" }))[0].id, "one");
  assert.equal((await net.readRecords(COLLECTION, "aa", { mode: "local" }))[0].id, "one");
  assert.deepEqual(calls, [NODE_A, NODE_B, NODE_B]);
});
