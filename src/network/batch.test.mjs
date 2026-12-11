import test from "node:test";
import assert from "node:assert/strict";
import { BlockBatch } from "./batch.js";

test("ready readers resolve while an unrelated chunk remains blocked; failures stay local", async () => {
  let release;
  const slow = new Promise((resolve) => {
    release = resolve;
  });
  const pool = new BlockBatch({
    maxZones: 1,
    maxParallel: 2,
    request: async (_c, locations) => {
      if (locations[0] === "b") {
        await slow;
        throw new Error("offline b");
      }
      return { answers: [`answer ${locations[0]}`], empty: [], unresolved: [] };
    },
  });
  const a = pool.submit("c", ["a"]);
  const b = pool.submit("c", ["b"]);
  const shared = pool.submit("c", ["a", "b"]);
  const rejectedB = assert.rejects(b, /offline b/),
    rejectedShared = assert.rejects(shared, /offline b/);
  let timeout;
  try {
    const ready = await Promise.race([
      a,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("a blocked behind b")), 1000);
      }),
    ]);
    assert.deepEqual(ready, { answers: ["answer a"], empty: [], unresolved: [] });
  } finally {
    clearTimeout(timeout);
    release();
  }
  await Promise.all([rejectedB, rejectedShared]);
});

test("a chunk rejected without an Error still rejects its dependent reader", async () => {
  const pool = new BlockBatch({
    request: () => Promise.reject(undefined),
  });
  await pool.submit("c", ["a"]).then(
    () => assert.fail("failed chunk resolved"),
    (reason) => assert.equal(reason, undefined),
  );
});
