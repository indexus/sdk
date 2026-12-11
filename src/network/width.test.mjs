// The IXB2 metric width is a session option (`width`, f32 by default) that
// reaches the wire call through the session's batch; a per-read `width`
// still works, and only bypasses the batch when it differs.

import test from "node:test";
import assert from "node:assert/strict";

import { Network } from "./index.js";
import { Peer } from "../wire/peers.js";
import { Zone } from "../tree/index.js";
import { withBlocks } from "./stub.testkit.mjs";

const BOOT = "AAAAAAAAAAAAAAAA";
// 16 characters, so a zone id has the width of a peer id.
const COLLECTION = "demoCollection00";

function stubApi() {
  const widths = [];
  const api = {
    widths,
    async ping(_protocol, ip, port) {
      return new Peer(BOOT, [ip], Number(port), ip);
    },
    async neighbors() {
      return [];
    },
    async readBlocks(_protocol, _peer, _collection, locations, options) {
      widths.push(options.width);
      // A child per zone, so a direct read settles on its first peer.
      const elements = locations.map((location) => new Zone(COLLECTION, `${location}x`, 2, []));
      return { elements, redirects: [], ingress: null };
    },
  };
  return api;
}

for (const mode of ["routed", "local"]) {
  test(`${mode}: the session metric width reaches readBlocks, f32 by default`, async () => {
    const api = stubApi();
    const net = new Network({
      api: withBlocks(api),
      hosts: ["127.0.0.1|21000"],
      concurrency: 4,
      mode,
      discovery: false,
    });
    await net.whenReady();
    await net.readZones(COLLECTION, ["a"]);
    await net.readZones(COLLECTION, ["b"], { width: "f64" });
    assert.deepEqual(api.widths, ["f32", "f64"]);

    const wide = stubApi();
    const f64 = new Network({
      api: withBlocks(wide),
      hosts: ["127.0.0.1|21000"],
      concurrency: 4,
      mode,
      discovery: false,
      width: "f64",
    });
    await f64.whenReady();
    await f64.readZones(COLLECTION, ["a"]);
    await f64.readZones(COLLECTION, ["b"], { width: "f32" });
    assert.deepEqual(wide.widths, ["f64", "f32"]);
  });
}

test("a per-read width bypasses the batch only when it differs", async () => {
  const api = stubApi();
  const net = new Network({
    api: withBlocks(api),
    hosts: ["127.0.0.1|21000"],
    concurrency: 4,
    discovery: false,
    width: "f64",
  });
  await net.whenReady();
  let batched = 0;
  const submit = net.reads.batch.submit.bind(net.reads.batch);
  net.reads.batch.submit = (...args) => {
    batched++;
    return submit(...args);
  };
  await net.readZones(COLLECTION, ["a"]);
  await net.readZones(COLLECTION, ["b"], { width: "f64" });
  await net.readZones(COLLECTION, ["c"], { width: "f32" });
  assert.equal(batched, 2);
  assert.deepEqual(api.widths, ["f64", "f64", "f32"]);
});
