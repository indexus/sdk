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
    await net.readZone(COLLECTION, "a");
    await net.readZone(COLLECTION, "b", { width: "f64" });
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
    await f64.readZone(COLLECTION, "a");
    await f64.readZone(COLLECTION, "b", { width: "f32" });
    assert.deepEqual(wide.widths, ["f64", "f32"]);
  });
}

test("a per-read width joins the session's batch only when it is the session's", async () => {
  const api = stubApi();
  const net = new Network({
    api: withBlocks(api),
    hosts: ["127.0.0.1|21000"],
    concurrency: 4,
    discovery: false,
    width: "f64",
  });
  await net.whenReady();
  const plans = [];
  const submit = net.reads.batch.submit.bind(net.reads.batch);
  net.reads.batch.submit = (...args) => {
    plans.push(args[4]?.key ?? "session");
    return submit(...args);
  };
  await net.readZone(COLLECTION, "a");
  await net.readZone(COLLECTION, "b", { width: "f64" });
  await net.readZone(COLLECTION, "c", { width: "f32" });
  assert.deepEqual(plans, ["session", "session", "routed;routed;f32"]);
  assert.deepEqual(api.widths, ["f64", "f64", "f32"]);
});

test("reads of one plan that is not the session's share one request", async () => {
  const api = stubApi();
  const net = new Network({
    api: withBlocks(api),
    hosts: ["127.0.0.1|21000"],
    concurrency: 4,
    discovery: false,
  });
  await net.whenReady();
  const read = (zone) => net.readZone(COLLECTION, zone, { width: "f64" });
  await Promise.all(["a", "b", "c"].map(read));
  assert.deepEqual(api.widths, ["f64"]);
});
