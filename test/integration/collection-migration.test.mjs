import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { buildCollectionAndSpace, descriptionName, Network } from "../../src/index.js";
import { encodeDescription } from "../../src/wire/collection.js";
import { coreAvailable, startStack } from "./stack.mjs";

const priorBounds = [631152000000, 4102444800000];
const bounds = [priorBounds[0], priorBounds[0] + 2 ** 42];
const instanceBounds = [0, 2 ** 32];
const depth = 14;
const sources = ["IdxPhotoMetaV1__", "IdxGoogPhotosV1_", "IdxVideosV1_____"];
const timestamps = [Date.UTC(2001, 0, 1), Date.UTC(2025, 5, 1), Date.UTC(2025, 5, 1) + 1];

function timeSpace(name, range) {
  return buildCollectionAndSpace({
    name,
    dimensions: [
      { name: "time", type: "linear", args: range },
      { name: "source_instance", type: "linear", args: instanceBounds },
    ],
  }).space;
}

function descriptor(name, range) {
  return encodeDescription({
    bitsPerChar: 6,
    width: 16,
    nonce: createHash("sha256").update("migration-test:" + name).digest().subarray(0, 16),
    recordDepths: [depth, depth],
    axes: [range, instanceBounds],
    schedule: Array.from({ length: 96 }, (_, bit) => bit % 2),
    schema: ["sum"],
  });
}

async function until(read, matches) {
  const end = Date.now() + 20000;
  for (;;) {
    const value = await read();
    if (matches(value)) return value;
    assert.ok(Date.now() < end, "migration read did not converge");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test("migrate a private time collection to a verified IXC1 ID", {
  skip: !coreAvailable(),
  timeout: 180000,
}, async () => {
  const stack = await startStack({ nodes: 2 });
  const previousBearer = globalThis.__INDEXUS_BEARER__;
  try {
    const token = await stack.token();
    globalThis.__INDEXUS_BEARER__ = token;
    const client = new Network({ hosts: stack.hosts, mode: "local" });
    await client.whenReady();

    const publish = (name, body) => fetch(stack.p2p[0] + "/collection/" + name, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
      body,
    });
    const oldShape = descriptor(sources[0], priorBounds);
    const rejected = await publish(await descriptionName(oldShape), oldShape);
    assert.equal(rejected.status, 400, await rejected.text());

    const newIDs = new Set();
    for (const oldID of sources) {
      assert.equal(await client.collectionDescription(oldID), null);
      const ix = descriptor(oldID, bounds);
      const newID = await descriptionName(ix);
      assert.ok(!newIDs.has(newID));
      newIDs.add(newID);
      const admitted = await publish(newID, ix);
      assert.equal(admitted.status, 204, await admitted.text());
      assert.equal(admitted.headers.get("x-indexus-hosts"), "2");
      const verified = await client.collectionDescription(newID);
      assert.deepEqual(verified.axes, [bounds, instanceBounds]);
      assert.deepEqual(verified.recordDepths, [depth, depth]);
      assert.deepEqual(verified.schema, ["sum"]);

      function address(space, time, sourceInstance) {
        return space.encode(space.newPoint([[time], [sourceInstance]]), depth);
      }
      const oldSpace = timeSpace(oldID, priorBounds);
      const newSpace = timeSpace(newID, verified.axes[0]);
      const oldRows = timestamps.map((time, i) => ({
        id: `sample-${i}`, location: address(oldSpace, time, 123456789),
        metrics: [i + 1], payload: { occurred_at_ms: time, source_instance: 123456789 },
      }));
      await client.writeRecords(oldID, oldRows);
      const readExact = (id, location) =>
        client.readRecords(id, location, { mode: "local", limit: 10 });
      const migrated = [];
      for (const old of oldRows) {
        const [row] = await until(() => readExact(oldID, old.location), rows => rows.length === 1);
        assert.equal(row.id, old.id);
        const point = row.payload.occurred_at_ms;
        const location = address(newSpace, point, row.payload.source_instance);
        const [min, max] = newSpace.decode(location)[0].value();
        assert.equal(max - min, 1);
        assert.ok(min < point && point <= max);
        const [instanceMin, instanceMax] = newSpace.decode(location)[1].value();
        assert.ok(instanceMin < row.payload.source_instance && row.payload.source_instance <= instanceMax);
        migrated.push({ id: row.id, location, payload: row.payload, metrics: row.metrics });
      }
      assert.equal(new Set(migrated.map(row => row.location)).size, timestamps.length);
      await client.writeRecords(newID, migrated);
      await client.writeRecords(newID, migrated);
      for (const expected of migrated) {
        const [row] = await until(
          () => readExact(newID, expected.location), rows => rows.length === 1,
        );
        assert.deepEqual(
          [row.id, row.location, row.payload, row.metrics],
          [expected.id, expected.location, expected.payload, expected.metrics],
        );
      }
      const sum = await until(async () => {
        const response = await client.readBlocks(newID, ["@"], { maxAge: 0 });
        const rows = response.answers.flatMap(answer => answer.blocks);
        return rows.reduce((total, block) => total + Array.from(block.count).reduce((a, b) => a + b, 0), 0);
      }, value => value === timestamps.length);
      assert.equal(sum, timestamps.length);
      assert.equal((await readExact(oldID, oldRows[0].location)).length, 1);
    }
  } finally {
    globalThis.__INDEXUS_BEARER__ = previousBearer;
    await stack.stop();
  }
});
