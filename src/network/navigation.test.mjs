/**
 * Both navigations over one `/blocks` engine.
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

function stubApi({ childrenByLocation = {}, redirectsByPeer = {}, deepFlags = [] } = {}) {
  const requests = [];
  return {
    requests,
    deepFlags,
    async ping(_protocol, ip, port) {
      return new Peer(NODE_A, [ip], Number(port), ip);
    },
    async readBlocks(_protocol, peer, collection, locations, options = {}) {
      requests.push({
        peer: peer.hash(),
        locations: [...locations],
        deep: options.deep === true,
        mode: options.mode,
        refresh: options.refresh === true,
        via: options.via || "",
        routingKey: options.routingKey instanceof Uint8Array,
      });
      deepFlags.push(options.deep === true);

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

async function connected(api, readOptions = {}) {
  const net = new Network("http", withBlocks(api), [HOST], 4, 100, readOptions);
  await net.whenReady();
  return net;
}

test("the default navigation is ingress, deep, with the routing key", async () => {
  const api = stubApi({ childrenByLocation: { aa: ["aaX"] } });
  const net = await connected(api);
  assert.deepEqual(net.readOptions(), {
    navigation: "ingress",
  });
  await net.readZones(COLLECTION, ["aa"]);
  assert.equal(api.requests[0].deep, true);
  assert.equal(api.requests[0].mode, undefined);
  assert.equal(api.requests[0].routingKey, true);
});

test("navigation=direct reads mode=local and follows redirects", async () => {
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
  const net = await connected(api, { navigation: "direct" });
  // Seed the owner so redirect insert is not the only path.
  net._table.insert(
    new Peer(NODE_B, ["10.0.0.2"], 21002, "10.0.0.2").id(),
    new Peer(NODE_B, ["10.0.0.2"], 21002, "10.0.0.2"),
  );

  const map = await net.readZones(COLLECTION, ["aa"]);
  assert.deepEqual(
    map.get("aa").map((c) => c.hash()),
    ["aaX"],
  );
  assert.ok(api.deepFlags.every((d) => d === false));
  assert.ok(api.requests.every((r) => r.mode === "local"));
  assert.ok(api.requests.some((r) => r.peer === NODE_B));
});

test("refreshing a direct read bypasses the client cache without a server refresh", async () => {
  const api = stubApi({ childrenByLocation: { aa: ["aaX"] } });
  const net = await connected(api, { navigation: "direct" });
  await net.readZones(COLLECTION, ["aa"]);
  await net.readZones(COLLECTION, ["aa"], { refresh: true, force: true });
  assert.equal(api.requests.length, 2);
  assert.ok(api.requests.every((request) =>
    !request.deep && !request.refresh && request.mode === "local"));
});

test("local record reads follow the owner a 409 names and remember it", async () => {
  const api = stubApi();
  const calls = [];
  api.readLocalRecords = async (_protocol, peer, _collection, location) => {
    calls.push(peer.hash());
    if (peer.hash() === NODE_A) {
      const owner = { name: NODE_B, ip: "10.0.0.2", port: 21002 };
      throw Object.assign(new Error("not owner"), { response: { status: 409, owner } });
    }
    return [{ location, id: "one", metrics: [] }];
  };
  const net = await connected(api, { navigation: "direct" });
  assert.equal((await net.readLocalRecords(COLLECTION, "aa"))[0].id, "one");
  assert.equal((await net.readLocalRecords(COLLECTION, "aa"))[0].id, "one");
  assert.deepEqual(calls, [NODE_A, NODE_B, NODE_B]);
});
