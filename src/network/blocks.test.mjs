// `readBlocks` against real HTTP nodes: the IXB2 answers reach the caller as
// they arrived, and stay in the one zone cache readZone reads too. Modes,
// owners, batching and cancellation are those of every read.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";

import { Network } from "./index.js";
import { readBlocks as wireReadBlocks } from "../api/blocks.js";
import { Peer } from "../wire/peers.js";
import { BLOCK_CONTENT_TYPE, suffixAt } from "../wire/block.js";
import { encodeBlocks } from "../store/testkit.mjs";

const COLLECTION = "demoCollection00";
const NAME_A = "AAAAAAAAAAAAAAAA";
const NAME_B = "BAAAAAAAAAAAAAAA";

const basic = readFileSync(new URL("../wire/testdata/basic.bin", import.meta.url));
const basicF64 = readFileSync(new URL("../wire/testdata/basic-f64.bin", import.meta.url));
const golden = JSON.parse(
  readFileSync(new URL("../wire/testdata/basic.json", import.meta.url), "utf8"),
);
const goldenF64 = JSON.parse(
  readFileSync(new URL("../wire/testdata/basic-f64.json", import.meta.url), "utf8"),
);

/**
 * A node on a local port. `answer(locations, url)` returns `{type, body}`;
 * every `/blocks` request is recorded as its list of locations.
 */
async function startNode(name, answer) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://node");
    const locations = url.searchParams.get("zone").split(",");
    requests.push({ locations, url });
    const { type, body, delayMs = 0 } = answer(locations, url);
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    res.writeHead(200, { "content-type": type });
    res.end(Buffer.from(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  return {
    name,
    port,
    requests,
    host: `127.0.0.1|${port}`,
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** The real `/blocks` call; peers are named without a ping. */
function apiFor(nodes) {
  return {
    async ping(_protocol, ip, port) {
      const node = nodes.find((candidate) => candidate.port === Number(port));
      return new Peer(node.name, [ip], Number(port), ip);
    },
    async neighbors() {
      return [];
    },
    readBlocks: wireReadBlocks,
  };
}

async function networkOn(nodes, options = {}) {
  const net = new Network({
    api: apiFor(nodes),
    hosts: [nodes[0].host],
    concurrency: 4,
    discovery: false,
    ...options,
  });
  await net.whenReady();
  return net;
}

function block(type = BLOCK_CONTENT_TYPE) {
  return (body) => ({ type, body });
}

/** One section of two children per requested zone, counts 2 and 3. */
function childrenOf(locations, options) {
  const sections = locations.map((location) => ({
    parent: location === "@" ? "" : location,
    suffixes: ["x", "y"],
    count: [2, 3],
    metrics: [[1.5, 2.5]],
  }));
  return encodeBlocks(sections, options);
}

function assertGolden(blocks, expected) {
  assert.equal(blocks.length, expected.sections.length);
  blocks.forEach((rows, i) => {
    const want = expected.sections[i];
    assert.equal(rows.parent, want.parent);
    assert.equal(rows.metricBytes, want.metricBytes);
    assert.deepEqual(
      Array.from({ length: rows.n }, (_, row) => suffixAt(rows, row)),
      want.suffixes,
    );
    assert.deepEqual(Array.from(rows.count), want.count);
    assert.deepEqual(Array.from(rows.metrics), want.metrics.flat());
  });
}

test("raw IXB2 f32: the body comes back whole, with views on it, and no element is built", async () => {
  const node = await startNode(NAME_A, () => block()(basic));
  try {
    const net = await networkOn([node]);
    const out = await net.readBlocks(COLLECTION, ["@", "7", "q"]);

    assert.equal(node.requests.length, 1);
    assert.equal(out.answers.length, 1);
    const [answer] = out.answers;
    assert.ok(answer.buffer instanceof ArrayBuffer);
    assert.equal(
      answer.buffer.byteLength,
      basic.byteLength,
      "the buffer is the body and nothing else",
    );
    assert.ok(Buffer.from(answer.buffer).equals(basic));
    assert.equal(answer.elements, undefined);
    for (const rows of answer.blocks) {
      assert.equal(rows.keys.buffer, answer.buffer);
      assert.equal(rows.count.buffer, answer.buffer);
      assert.ok(rows.metrics instanceof Float32Array);
      assert.equal(rows.metrics.buffer, answer.buffer);
    }
    assertGolden(answer.blocks, golden);
    assert.deepEqual(answer.redirects, golden.redirects);

    // "q" was answered without a section.
    assert.deepEqual(out.empty, ["q"]);
    assert.deepEqual(out.unresolved, []);
    const cached = await net.readBlocks(COLLECTION, ["@", "7", "q"]);
    assert.equal(node.requests.length, 1, "the zone cache answers the second read");
    assert.equal(cached.answers[0], answer, "with the same answer, not a copy");
    assert.deepEqual(cached.empty, ["q"]);
  } finally {
    await node.stop();
  }
});

test("raw IXB2 f64: metrics are Float64Array views on the body", async () => {
  const node = await startNode(NAME_A, () => block()(basicF64));
  try {
    const net = await networkOn([node]);
    const out = await net.readBlocks(COLLECTION, ["@", "7"], { width: "f64" });

    assert.equal(node.requests[0].url.searchParams.get("metrics"), "f64");
    const [answer] = out.answers;
    assert.equal(answer.buffer.byteLength, basicF64.byteLength);
    for (const rows of answer.blocks) {
      assert.ok(rows.metrics instanceof Float64Array);
      assert.equal(rows.metrics.buffer, answer.buffer);
    }
    assertGolden(answer.blocks, goldenF64);
  } finally {
    await node.stop();
  }
});

test("a session in f64 reads through its batch", async () => {
  const node = await startNode(NAME_A, () => block()(basicF64));
  try {
    const net = await networkOn([node], { width: "f64" });
    const [a, b] = await Promise.all([
      net.readBlocks(COLLECTION, ["@"]),
      net.readBlocks(COLLECTION, ["7"]),
    ]);
    assert.equal(node.requests.length, 1);
    assert.equal(node.requests[0].url.searchParams.get("metrics"), "f64");
    assert.equal(a.answers[0], b.answers[0]);
    assert.ok(a.answers[0].blocks[0].metrics instanceof Float64Array);
  } finally {
    await node.stop();
  }
});

test("readers of one tick share one request and the same answer", async () => {
  const node = await startNode(NAME_A, (locations) =>
    block()(childrenOf(locations.filter((zone) => zone !== "e"))),
  );
  try {
    const net = await networkOn([node]);
    const [first, second, third] = await Promise.all([
      net.readBlocks(COLLECTION, ["a", "b"]),
      net.readBlocks(COLLECTION, ["b", "c"]),
      net.readBlocks(COLLECTION, ["e"]),
    ]);

    assert.equal(node.requests.length, 1, "one batch for the three callers");
    assert.deepEqual(node.requests[0].locations, ["a", "b", "c", "e"]);
    assert.equal(first.answers.length, 1);
    assert.equal(first.answers[0], second.answers[0]);
    assert.equal(first.answers[0], third.answers[0]);
    assert.deepEqual(
      first.answers[0].blocks.map((rows) => rows.parent),
      ["a", "b", "c"],
    );

    // Each caller is told about its own zones only.
    assert.deepEqual([first.empty, second.empty, third.empty], [[], [], ["e"]]);
    assert.deepEqual([first.unresolved, second.unresolved, third.unresolved], [[], [], []]);
  } finally {
    await node.stop();
  }
});

test("a read joins the read already on the wire for its zone", async () => {
  const node = await startNode(NAME_A, (locations) => ({
    ...block()(childrenOf(locations)),
    delayMs: 40,
  }));
  try {
    const net = await networkOn([node]);
    const early = net.readBlocks(COLLECTION, ["a"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const late = net.readBlocks(COLLECTION, ["a"]);
    const [first, second] = await Promise.all([early, late]);

    assert.equal(node.requests.length, 1);
    assert.equal(first.answers[0], second.answers[0]);
    assert.equal(net.stats().coalescedJoins, 1);
  } finally {
    await node.stop();
  }
});

test("readZone joins the readBlocks already on the wire for its zone", async () => {
  const node = await startNode(NAME_A, (locations) => ({
    ...block()(childrenOf(locations)),
    delayMs: 30,
  }));
  try {
    const net = await networkOn([node]);
    const raw = net.readBlocks(COLLECTION, ["a"]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const elements = await net.readZone(COLLECTION, "a");
    await raw;

    assert.equal(node.requests.length, 1);
    assert.deepEqual(
      elements.map((element) => element.hash()),
      ["ax", "ay"],
    );
  } finally {
    await node.stop();
  }
});

test("a batch is cut in requests of maxZones zones", async () => {
  const node = await startNode(NAME_A, (locations) => block()(childrenOf(locations)));
  try {
    const net = await networkOn([node], { maxZones: 2 });
    const out = await net.readBlocks(COLLECTION, ["a", "b", "c", "d", "e"]);

    assert.equal(node.requests.length, 3);
    assert.equal(out.answers.length, 3);
    assert.deepEqual(
      out.answers.flatMap((answer) => answer.blocks.map((rows) => rows.parent)).sort(),
      ["a", "b", "c", "d", "e"],
    );
    assert.deepEqual(out.unresolved, []);
  } finally {
    await node.stop();
  }
});

test("local: redirects are followed and the owner is remembered", async () => {
  // A owns nothing and names B for every zone but "e"; B has the rows, none for "e".
  let b;
  const a = await startNode(NAME_A, (locations) =>
    block()(
      encodeBlocks([], {
        redirects: locations
          .filter((zone) => zone !== "e")
          .map((location) => ({ location, name: NAME_B, ip: "127.0.0.1", port: b.port })),
      }),
    ),
  );
  b = await startNode(NAME_B, (locations) =>
    block()(childrenOf(locations.filter((zone) => zone !== "e"))),
  );
  try {
    const net = await networkOn([a, b], { mode: "local" });
    assert.deepEqual(
      net.listPeers().map((peer) => peer.hash),
      [NAME_A],
      "the table starts with A alone",
    );

    const out = await net.readBlocks(COLLECTION, ["a", "b", "e"]);
    assert.equal(
      out.answers.length,
      1,
      "the redirect-only answer carries no rows and is not handed over",
    );
    assert.deepEqual(
      out.answers[0].blocks.map((rows) => rows.parent),
      ["a", "b"],
    );
    assert.equal(b.requests.length, 1);
    // "e" had no redirect, so it is probed on the next nearest peer, in the same batch.
    assert.deepEqual(b.requests[0].locations, ["a", "b", "e"]);
    assert.equal(b.requests[0].url.searchParams.get("mode"), "local");
    assert.deepEqual(out.empty, ["e"], "no rows and no redirect up to the root: empty");
    assert.deepEqual(out.unresolved, []);

    assert.equal(net.peers.owner(COLLECTION, "a").hash(), NAME_B);
    assert.equal(net.peers.owner(COLLECTION, "b").hash(), NAME_B);

    // The remembered owner is asked first: no redirect round the second time.
    const before = a.requests.length;
    const again = await net.readBlocks(COLLECTION, ["a"], { mode: "fresh", maxAge: 0 });
    assert.equal(a.requests.length, before);
    assert.equal(b.requests.length, 2);
    assert.deepEqual(
      again.answers[0].blocks.map((rows) => rows.parent),
      ["a"],
    );
  } finally {
    await a.stop();
    await b.stop();
  }
});

test("a canceled read rejects and closes its request", async () => {
  const node = await startNode(NAME_A, (locations) => ({
    ...block()(childrenOf(locations)),
    delayMs: 200,
  }));
  try {
    const net = await networkOn([node]);
    const controller = new AbortController();
    const read = net.readBlocks(COLLECTION, ["a"], { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(read, { name: "AbortError" });
    assert.equal(net.reads.inflight.size, 0);
  } finally {
    await node.stop();
  }
});

test("a zone whose node cannot be reached is unresolved, not empty", async () => {
  const node = await startNode(NAME_A, (locations) => block()(childrenOf(locations)));
  const net = await networkOn([node], { mode: "local" });
  await node.stop();
  const out = await net.readBlocks(COLLECTION, ["a"]);
  assert.deepEqual(out.answers, []);
  assert.deepEqual(out.empty, []);
  assert.deepEqual(out.unresolved, ["a"]);
  assert.equal(net.stats().cacheZones, 0, "an unresolved zone is not cached");
});

test("routed: the zones the ingress could not resolve are unresolved, not empty", async () => {
  const unresolved = readFileSync(new URL("../wire/testdata/unresolved.bin", import.meta.url));
  const want = JSON.parse(
    readFileSync(new URL("../wire/testdata/unresolved.json", import.meta.url), "utf8"),
  );
  const node = await startNode(NAME_A, () => block()(unresolved));
  try {
    const net = await networkOn([node]);
    const zones = [...want.unresolved, ...want.sections.map((section) => section.parent || "@")];
    const out = await net.readBlocks(COLLECTION, zones);
    assert.deepEqual(out.unresolved, want.unresolved);
    const children = await Promise.all(zones.map((zone) => net.readZone(COLLECTION, zone)));
    for (const zone of want.unresolved) assert.equal(children[zones.indexOf(zone)], null);
    assert.equal(node.requests.length, 2, "an unresolved zone is asked again");
  } finally {
    await node.stop();
  }
});

test("a read of no zone asks nothing", async () => {
  const node = await startNode(NAME_A, () => block()(basic));
  try {
    const net = await networkOn([node]);
    assert.deepEqual(await net.readBlocks(COLLECTION, []), {
      answers: [],
      empty: [],
      unresolved: [],
    });
    assert.equal(node.requests.length, 0);
  } finally {
    await node.stop();
  }
});
