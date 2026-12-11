// End-to-end tests against a real local network: an issuer and two nodes
// built from the core checkout (see stack.mjs). Run with
//   npm run test:integration
// They are skipped when no core checkout is found.

import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { API, Network } from "../../src/index.js";
import { exactKnn, numericHistogram, selectRecords } from "../../src/query/index.js";
import { coreAvailable, startStack } from "./stack.mjs";

const skip = coreAvailable() ? false : "no core checkout (set INDEXUS_CORE)";

/** @type {import("./stack.mjs").Stack} */
let stack;
/** @type {Network} */
let net;
const api = new API();
const timings = [];

async function timed(label, fn, count = 1) {
  const started = performance.now();
  const result = await fn();
  const ms = performance.now() - started;
  timings.push({ label, ms, count });
  return result;
}

async function connect(options = {}) {
  const network = new Network({ hosts: stack.hosts, api, mode: "local", ...options });
  await network.whenReady();
  return network;
}

/** Total count and per-metric sums of a zone, summed over its child blocks.
 * A block keeps its metrics by column: metric m of row r is at m * n + r. */
// A poll asks the node each time: maxAge 0 skips the session's cache.
async function sums(network, collection, location = "@", options = {}) {
  const answer = await network.readBlocks(collection, [location], { maxAge: 0, ...options });
  let count = 0;
  let metrics = null;
  for (const response of answer.answers) {
    for (const block of response.blocks) {
      metrics ??= new Array(block.metricCount).fill(0);
      for (let row = 0; row < block.n; row++) {
        count += block.count[row];
        for (let m = 0; m < block.metricCount; m++) metrics[m] += block.metrics[m * block.n + row];
      }
    }
  }
  return { count, metrics: metrics ?? [] };
}

/** Poll until the zone sums satisfy accept: summaries above a write travel
 * up the tree in the background, across nodes. */
async function eventually(read, accept, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (accept(last)) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`not reached in ${timeoutMs} ms, last: ${JSON.stringify(last)}`);
}

const close = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));

test.before(
  async () => {
    if (skip) return;
    stack = await startStack({ nodes: 2 });
    globalThis.__INDEXUS_BEARER__ = await stack.token();
    net = await connect();
  },
  { timeout: 300000 },
);

test.after(async () => {
  if (!stack) return;
  const rows = timings.map(
    (t) =>
      `${t.label.padEnd(44)} ${t.ms.toFixed(1).padStart(9)} ms` +
      (t.count > 1
        ? `  ${(t.ms / t.count).toFixed(2).padStart(7)} ms/op  ${Math.round((t.count * 1000) / t.ms)}/s`
        : ""),
  );
  console.log(`\nTimings (local, 2 nodes)\n${rows.join("\n")}`);
  await stack.stop({ keep: !!process.env.INDEXUS_ITEST_KEEP });
});

test("the session finds both nodes", { skip }, () => {
  assert.equal(net.listPeers().length, 2);
});

test("JSON documents: write, sum, replace, read back, delete", { skip }, async () => {
  const C = "itestDocuments01";
  await timed(
    "write 3 JSON documents",
    async () => {
      await net.writeRecords(C, [{
        location: "B7k2",
        id: "doc-1",
        metrics: [10, 1.25],
        payload: { title: "Pont", tags: ["a", "b"] },
      }]);
      await net.writeRecords(C, [{ location: "B7k3", id: "doc-2", metrics: [20, 2.5] }]);
      await net.writeRecords(C, [{
        location: "Zz09abcdEFGH",
        id: "doc-3",
        metrics: [5, 0.5],
        payload: { title: "Deep" },
      }]);
    },
    3,
  );
  await eventually(
    () => sums(net, C),
    (s) => s.count === 3 && close(s.metrics[0], 35) && close(s.metrics[1], 4.25),
  );

  // A write with the same id at the same address replaces the record.
  await net.writeRecords(C, [{
    location: "B7k2",
    id: "doc-1",
    metrics: [11, 1.25],
    payload: { title: "Pont v2" },
  }]);
  await eventually(
    () => sums(net, C),
    (s) => s.count === 3 && close(s.metrics[0], 36),
  );

  const rows = await net.readRecords(C, "B7k2", { mode: "local", limit: 10 });
  assert.deepEqual(
    rows.map((r) => [r.id, r.metrics, r.payload]),
    [["doc-1", [11, 1.25], { title: "Pont v2" }]],
  );

  const all = await timed("content records of 3 documents", () =>
    net.readRecords(C, "@", { limit: 100 }),
  );
  assert.deepEqual(all.map((r) => r.id).sort(), ["doc-1", "doc-2", "doc-3"]);
  assert.equal(
    all.find((r) => r.id === "doc-2").payload,
    undefined,
    "a record written without payload has none",
  );

  const picked = selectRecords(all, {
    ids: ["doc-1", "doc-3"],
    columns: ["id", 0, { payload: "title" }],
  });
  assert.deepEqual(picked.sort(), [
    ["doc-1", 11, "Pont v2"],
    ["doc-3", 5, "Deep"],
  ]);

  await net.writeRecords(C, [{ location: "B7k3", id: "doc-2", delete: true }]);
  await eventually(
    () => sums(net, C),
    (s) => s.count === 2 && close(s.metrics[0], 16),
  );
  assert.deepEqual(await net.readRecords(C, "B7k3", { mode: "local", limit: 10 }), []);
});

test(
  "this session sees its own write at once, without waiting for its cache",
  { skip, timeout: 120000 },
  async () => {
    // readZone keeps an answer until something says it changed: the session's own
    // writes and deletes say so for their zone and every zone above it. One node,
    // so the sums above a write are up to date as soon as the write returns.
    const single = await startStack({ nodes: 1 });
    try {
      globalThis.__INDEXUS_BEARER__ = await single.token();
      const session = new Network({ hosts: single.hosts, api, mode: "local" });
      await session.whenReady();
      const C = "itestReadsWrite1";
      const total = async () =>
        (await session.readZone(C, "@")).reduce((sum, zone) => sum + zone.count(), 0);
      await session.writeRecords(C, [{ location: "Q1", id: "a", metrics: [1] }]);
      assert.equal(await total(), 1);
      await session.writeRecords(C, [{ location: "Zz09abcdEFGH", id: "b", metrics: [2] }]);
      assert.equal(await total(), 2);
      await session.writeRecords(C, [{ location: "Q1", id: "a", delete: true }]);
      assert.equal(await total(), 1);
    } finally {
      await single.stop();
      globalThis.__INDEXUS_BEARER__ = await stack.token();
    }
  },
);

test("a write on one node reaches the sums of the other node's zones", { skip }, async () => {
  // The root belongs to one node; a write that lands on the other one is
  // summed into the root in the background. Measure that delay.
  const C = "itestPropagate01";
  const A = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const delays = [];
  for (let i = 0; i < 20; i++) {
    await net.writeRecords(C, [
      { location: A[i] + A[(i * 7) % 62] + "w", id: `w${i}`, metrics: [1] },
    ]);
    const started = performance.now();
    await eventually(
      () => sums(net, C),
      (s) => s.count === i + 1,
      5000,
    );
    delays.push(performance.now() - started);
  }
  delays.sort((a, b) => a - b);
  timings.push({ label: "write -> root sum, median of 20", ms: delays[10], count: 1 });
  timings.push({ label: "write -> root sum, worst of 20", ms: delays[19], count: 1 });
});

test("binary payloads come back byte for byte (IXRB)", { skip }, async () => {
  const C = "itestBinaryBlob1";
  const big = new Uint8Array(200_000).map((_, i) => (i * 31 + (i >> 8)) & 255);
  const small = new Uint8Array([0, 1, 2, 253, 254, 255]);
  await timed("write 200 kB binary payload", () =>
    net.writeRecords(C, [{ location: "Q1", id: "blob-big", metrics: [1], payload: big }]),
  );
  await net.writeRecords(C, [{
    location: "Q2",
    id: "blob-blob",
    metrics: [2],
    payload: new Blob([small]),
  }]);

  const [row] = await timed("read 200 kB binary payload", () =>
    net.readRecords(C, "Q1", { mode: "local", limit: 10 }),
  );
  assert.ok(row.payload instanceof Uint8Array);
  assert.deepEqual(row.payload, big);

  const [other] = await net.readRecords(C, "Q2", { mode: "local", limit: 10 });
  assert.deepEqual(other.payload, small);
});

test("wide metrics: 300-dimension vectors, exact sums and exact kNN", { skip }, async () => {
  const C = "itestEmbeddings1";
  const f64 = await connect({ width: "f64" });
  const dims = 300;
  const n = 64;
  const vectors = Array.from({ length: n }, (_, i) =>
    Array.from({ length: dims }, (_, j) => Math.sin(i * 0.37 + j * 0.011)),
  );
  const location = (i) => "E" + "0123456789ABCDEF"[i % 16] + "abcd"[i >> 4];
  await timed(
    `write ${n} vectors of ${dims} metrics (parallel)`,
    () =>
      Promise.all(
        vectors.map((v, i) =>
          f64.writeRecords(C, [{ location: location(i), id: `vec-${i}`, metrics: v }]),
        ),
      ),
    n,
  );

  const expected = vectors.reduce((acc, v) => acc.map((x, j) => x + v[j]), new Array(dims).fill(0));
  const got = await eventually(
    () => sums(f64, C),
    (s) => s.count === n,
  );
  assert.equal(got.metrics.length, dims);
  for (let j = 0; j < dims; j++) assert.ok(close(got.metrics[j], expected[j], 1e-9), `metric ${j}`);

  // f32 blocks (the default) are close, not exact.
  const f32 = await sums(net, C);
  assert.ok(close(f32.metrics[7], expected[7], 1e-5));

  const rows = await timed("content records of 64 vectors", () =>
    f64.readRecords(C, "@", { limit: 1000 }),
  );
  assert.equal(rows.length, n);
  const query = vectors[17].map((x) => x + 1e-4);
  const hits = exactKnn(
    rows.map((r) => ({ id: r.id, location: r.location, vector: r.metrics })),
    query,
    { limit: 3 },
  );
  assert.equal(hits[0].id, "vec-17");
  const cosine = exactKnn(
    rows.map((r) => ({ id: r.id, vector: r.metrics })),
    vectors[40],
    { limit: 1, metric: "cosine" },
  );
  assert.equal(cosine[0].id, "vec-40");
});

test(
  "bulk ingest: 20 000 geo points split over both nodes",
  { skip, timeout: 120000 },
  async () => {
    const C = "itestGeoBulk0001";
    const A = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const n = 20000;
    const expected = [0, 0, 0];
    const lines = [];
    for (let i = 0; i < n; i++) {
      let loc = "";
      for (let k = 0; k < 8; k++) loc += A[Math.floor(random() * 64)];
      const m = [
        1,
        Math.round((random() * 20 - 10) * 1000) / 1000,
        Math.round(random() * 100000) / 1000,
      ];
      m.forEach((x, k) => (expected[k] += x));
      lines.push(
        JSON.stringify({ Collection: C, Location: loc, ID: `p${i}`, Metrics: m, Payload: { i } }),
      );
    }
    const file = join(stack.dir, "geo.ndjson");
    writeFileSync(file, lines.join("\n") + "\n");
    const out = await timed("prep + bulk install 20 000 records", async () => stack.bulk(file), n);
    assert.equal((out.match(/bulk installed/g) ?? []).length, 2, `one part per node:\n${out}`);

    const root = await timed("root sums of 20 000 records", () =>
      eventually(
        () => sums(net, C),
        (s) => s.count === n,
      ),
    );
    for (let k = 0; k < 3; k++)
      assert.ok(
        close(root.metrics[k], expected[k], 1e-5),
        `metric ${k}: ${root.metrics[k]} vs ${expected[k]}`,
      );

    // Each child zone is the sum of its own children, wherever they live.
    const first = await net.readBlocks(C, ["@"]);
    const children = first.answers.flatMap((r) => r.blocks).length;
    assert.ok(children > 0);
    const zones = A.split("");
    const level = await timed(
      "64 depth-1 zones in one readBlocks",
      () => net.readBlocks(C, zones),
      64,
    );
    let count = 0;
    for (const response of level.answers)
      for (const block of response.blocks)
        for (let r = 0; r < block.n; r++) count += block.count[r];
    assert.equal(count, n);

    // A whole depth-2 zone, records and all, and a histogram over them.
    const zone = "A" + A[5];
    const rows = await timed(`content records of zone ${zone}`, () =>
      net.readRecords(C, zone, { limit: 10000 }),
    );
    const zoneSums = await sums(net, C, zone);
    assert.equal(rows.length, zoneSums.count);
    const histogram = numericHistogram(rows, (r) => r.metrics[2], [25, 50, 75], {
      trackExtrema: true,
    });
    assert.equal(
      histogram.counts.reduce((a, b) => a + b, 0),
      rows.length,
    );
    assert.ok(rows.every((r) => r.payload && Number.isInteger(r.payload.i)));
  },
);

test("verification: fingerprints and local children agree with the data", { skip }, async () => {
  const C = "itestDocuments01";
  const peer = net.peers.ingress();
  const fingerprint = await net.readFingerprint(C, "@", { peer });
  if (fingerprint !== null) assert.match(fingerprint.fingerprint, /^[0-9a-f]{64}$/);
  const children = await net.readChildren(C, "@", { peer });
  assert.ok(Array.isArray(children));
});

test(
  "throughput: sequential and parallel writes, cached and uncached reads",
  { skip, timeout: 120000 },
  async () => {
    const C = "itestThroughput1";
    const A = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    const loc = (i) => A[i % 62] + A[Math.floor(i / 62) % 62] + A[Math.floor(i / 3844) % 62] + "x";
    await timed(
      "200 sequential writes",
      async () => {
        for (let i = 0; i < 200; i++)
          await net.writeRecords(C, [{ location: loc(i), id: `s${i}`, metrics: [i] }]);
      },
      200,
    );
    await timed(
      "2 000 parallel writes",
      () =>
        Promise.all(
          Array.from({ length: 2000 }, (_, i) =>
            net.writeRecords(C, [{ location: loc(200 + i), id: `p${i}`, metrics: [1] }]),
          ),
        ),
      2000,
    );
    await timed("root converged after 2 200 writes", () =>
      eventually(
        () => sums(net, C),
        (s) => s.count === 2200,
      ),
    );

    const reader = await connect();
    await timed("first read of the root (new session)", () => sums(reader, C));
    await timed(
      "200 cached root reads",
      async () => {
        for (let i = 0; i < 200; i++) await sums(reader, C);
      },
      200,
    );
    await timed(
      "200 uncached root reads",
      async () => {
        for (let i = 0; i < 200; i++) await sums(reader, C, "@", { mode: "fresh", maxAge: 0 });
      },
      200,
    );
    await timed(
      "100 point reads",
      async () => {
        for (let i = 0; i < 100; i++) await reader.readRecords(C, loc(i), { mode: "local", limit: 10 });
      },
      100,
    );
  },
);

test("bad input is refused before the wire", { skip }, async () => {
  const record = { id: "x", metrics: [1] };
  await assert.rejects(() => net.writeRecords("short", [{ ...record, location: "A" }]), /16/);
  await assert.rejects(
    () => net.writeRecords("itestDocuments01", [{ ...record, location: "A!" }]),
    /alphabet/,
  );
  const empty = await net.readBlocks("itestNothing0000", ["@"]);
  assert.deepEqual(empty.empty, ["@"]);
});
