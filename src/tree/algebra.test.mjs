import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeDescription } from "../wire/collection.js";
import { cellOrder, foldInCellOrder, isTyped, liftValue } from "./algebra.js";

// Written by go-indexus-core internal/algebra (TestDescriptionVectorsForTheClient).
const vectors = JSON.parse(
  readFileSync(new URL("../wire/testdata/description_vectors.json", import.meta.url)),
);
const hex = (s) => Uint8Array.from(s.match(/../g).map((b) => parseInt(b, 16)));

test("cell order and folds match the Go code to the last bit", () => {
  for (const v of vectors) {
    const d = decodeDescription(hex(v.bytes));
    for (const [location, key] of Object.entries(v.cellOrder)) {
      assert.deepEqual(cellOrder(d.bitsPerChar, v.name, location), key, location);
    }
    const parts = v.fold.records.map((r) => ({ location: r.location, id: r.id, value: liftValue(d.schema, r.metrics) }));
    const got = foldInCellOrder(d, v.name, parts);
    assert.equal(got.count, v.fold.count);
    assert.equal(got.cols.length, v.fold.cols.length);
    got.cols.forEach((x, i) => assert.ok(Object.is(x, v.fold.cols[i]), `${v.name} column ${i} (${d.schema[i]}): ${x} vs ${v.fold.cols[i]}`));
    assert.equal(isTyped(d), d.schema.some((k) => k !== "sum"));
  }
});
