import { test } from "node:test";
import assert from "node:assert/strict";
import { expand } from "./expand.js";
import { run } from "./descent.js";
import { Zone } from "../../tree/zone.js";

for (const records of [false, true])
  test(`Nearby ${records ? "record" : "zone"} reads carry cancellation and never ingest canceled data`, async () => {
    const controller = new AbortController();
    let resolve, seen;
    const read = (...args) => {
      seen = args.at(-1).signal;
      return new Promise((yes) => {
        resolve = yes;
      });
    };
    const network = records ? { loadRecords: read } : { readZones: read };
    const context = { options: { signal: controller.signal }, network };
    const promise = expand.call(context, new Zone("demo", "a", 3, [3]), () =>
      assert.fail("canceled result was ingested"),
    );
    const rejected = assert.rejects(promise, { code: "ERR_CANCELED" });
    assert.equal(seen, controller.signal);
    controller.abort();
    resolve([]);
    await rejected;
  });

test("Nearby stops its traversal before preparing another layer after cancellation", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    run.call({
      options: { signal: controller.signal },
      prepare: () => assert.fail("obsolete traversal continued"),
    }),
    { code: "ERR_CANCELED" },
  );
});
