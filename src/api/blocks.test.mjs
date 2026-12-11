import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { readBlocks, responseWireBytes } from "./blocks.js";
import { BLOCK_CONTENT_TYPE } from "../wire/block.js";
import { withNode, reply } from "./node.testkit.mjs";

const ixb2 = readFileSync(new URL("../wire/testdata/basic.bin", import.meta.url));
const golden = JSON.parse(readFileSync(new URL("../wire/testdata/basic.json", import.meta.url), "utf8"));
const rows = golden.sections.reduce((sum, section) => sum + section.count.length, 0);

test("GET /blocks names its zones and only the options asked", async () => {
  await withNode(reply(200, { "content-type": BLOCK_CONTENT_TYPE }, ixb2), async (peer, requests) => {
    await readBlocks("http", peer, "places", ["@", "7"]);
    await readBlocks("http", peer, "places", ["a"], {
      mode: "local",
      width: "f64",
      columns: [0, 3],
      routingKey: Uint8Array.of(1, 2),
    });
    await readBlocks("http", peer, "places", ["a"], { mode: "routed" });
    await readBlocks("http", peer, "places", ["a"], { mode: "fresh" });
    const [plain, full, routed, fresh] = requests.map((r) => r.url);
    assert.equal(routed.searchParams.get("mode"), null, "routed is the default, never sent");
    assert.equal(fresh.searchParams.get("mode"), "fresh");
    assert.equal(plain.pathname, "/blocks");
    assert.deepEqual([...plain.searchParams], [["collection", "places"], ["zone", "@,7"]]);
    assert.deepEqual(Object.fromEntries(full.searchParams), {
      collection: "places",
      zone: "a",
      mode: "local",
      metrics: "f64",
      columns: "0,3",
    });
    assert.equal(requests[1].headers["x-indexus-routing-key"], "AQI");
  });
});

test("an IXB2 answer is the body in its own buffer, its blocks views on it, with its redirects", async () => {
  await withNode(reply(200, { "content-type": `${BLOCK_CONTENT_TYPE}; charset=binary` }, ixb2), async (peer) => {
    const out = await readBlocks("http", peer, "places", ["@", "7"]);
    assert.ok(out.buffer instanceof ArrayBuffer);
    assert.equal(out.buffer.byteLength, ixb2.byteLength);
    assert.equal(out.blocks.length, golden.sections.length);
    assert.equal(out.blocks[0].keys.buffer, out.buffer);
    assert.deepEqual(Array.from(out.blocks[0].count), golden.sections[0].count);
    assert.deepEqual(out.redirects, golden.redirects);
    assert.equal(out.bytes, ixb2.byteLength);
    assert.equal(out.rows, rows);
  });
});

test("an answer that is not IXB2 is a read error; no zone is no request", async () => {
  await withNode(reply(200, { "content-type": "application/octet-stream" }, "x"), async (peer, requests) => {
    await assert.rejects(readBlocks("http", peer, "places", ["@"]), /Expected application\/vnd.indexus.block/);
    assert.deepEqual(await readBlocks("http", peer, "places", []), {
      buffer: null,
      blocks: [],
      redirects: [],
      unresolved: [],
      ingress: null,
    });
    assert.equal(requests.length, 1);
  });
});

test("chunked gzip size comes from matching Resource Timing, not decoded size", () => {
  assert.equal(responseWireBytes({}, [{ startTime: 30, encodedBodySize: 500 }], 25), 500);
  assert.ok(Number.isNaN(responseWireBytes({}, [{ startTime: 10, encodedBodySize: 1000 }], 25)));
  assert.equal(responseWireBytes({ "content-length": "800" }), 800);
  assert.equal(responseWireBytes({ "content-length": "800" }, [{ startTime: 30, encodedBodySize: 500 }], 25), 500);
});
