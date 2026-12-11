/**
 * Unit tests for the Sum helpers (core wire.Sum).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  sumCount,
  sumCountEqual,
  sumEqual,
  sumMetrics,
  sumSubtract,
  sumAdd,
  sumOf,
} from "./sum.js";
import { Record } from "./record.js";
import { Zone } from "./zone.js";

describe("sum readers", () => {
  it("reads cube cells, Zones and Records alike", () => {
    assert.equal(sumCount({ count: 3 }), 3);
    assert.equal(sumCount({ _count: 4 }), 4);
    assert.equal(sumCount(new Zone("col", "AB", 5, [1])), 5);
    assert.equal(sumCount(null), 0);

    assert.deepEqual(sumMetrics({ metrics: [1, 2] }), [1, 2]);
    assert.deepEqual(sumMetrics({ _metrics: [3] }), [3]);
    assert.deepEqual(sumMetrics(new Zone("col", "AB", 5, [7])), [7]);
    assert.deepEqual(sumMetrics(null), []);
  });
});

describe("sumEqual", () => {
  it("matches equal count and metrics", () => {
    assert.equal(sumEqual({ count: 3, metrics: [1, 2] }, { count: 3, metrics: [1, 2] }), true);
  });

  it("rejects count mismatch", () => {
    assert.equal(sumEqual({ count: 3, metrics: [1] }, { count: 4, metrics: [1] }), false);
  });

  it("rejects metrics shape mismatch", () => {
    assert.equal(sumEqual({ count: 1, metrics: [1, 2] }, { count: 1, metrics: [1] }), false);
  });

  it("rejects metrics value mismatch beyond epsilon", () => {
    assert.equal(
      sumEqual({ count: 1, metrics: [1] }, { count: 1, metrics: [1.001] }, 1e-9),
      false,
    );
  });

  it("accepts Zone-style _count/_metrics", () => {
    assert.equal(
      sumEqual({ _count: 2, _metrics: [10, 20] }, { count: 2, metrics: [10, 20] }),
      true,
    );
  });

  it("treats nullish as unequal unless both nullish", () => {
    assert.equal(sumEqual(null, null), true);
    assert.equal(sumEqual(null, { count: 0, metrics: [] }), false);
  });
});

describe("sumCountEqual", () => {
  it("ignores metrics that differ", () => {
    assert.equal(
      sumCountEqual(
        { count: 554187, metrics: [1_234_567.89] },
        { count: 554187, metrics: [1_234_570.11] },
      ),
      true,
    );
  });

  it("rejects count mismatch", () => {
    assert.equal(sumCountEqual({ count: 3, metrics: [] }, { count: 4, metrics: [] }), false);
  });

  it("reads Zone-style _count", () => {
    assert.equal(sumCountEqual({ _count: 2 }, new Zone("col", "AB", 2, [9])), true);
  });

  it("treats nullish as unequal unless both nullish", () => {
    assert.equal(sumCountEqual(null, null), true);
    assert.equal(sumCountEqual(null, { count: 0 }), false);
  });
});

describe("sumAdd", () => {
  it("folds position by position", () => {
    assert.deepEqual(sumAdd([1, 2], [10, 20]), [11, 22]);
  });

  it("only touches the positions a narrower delta carries", () => {
    assert.deepEqual(sumAdd([1, 2, 3], [10]), [11, 2, 3]);
  });

  it("widens on a wider delta rather than dropping a column", () => {
    assert.deepEqual(sumAdd([1], [10, 20, 30]), [11, 20, 30]);
  });

  it("leaves no holes when widening", () => {
    const summed = sumAdd([1], [0, 0, 5]);
    assert.ok(summed.every((v) => Number.isFinite(v)));
    assert.deepEqual(summed, [1, 0, 5]);
  });

  it("returns a fresh vector when the target is absent", () => {
    const delta = [1, 2];
    const summed = sumAdd(undefined, delta);
    assert.deepEqual(summed, [1, 2]);
    assert.notEqual(summed, delta);
  });
});

describe("sumSubtract", () => {
  it("is the inverse of sumAdd", () => {
    assert.deepEqual(sumSubtract([11, 22], [10, 20]), [1, 2]);
  });

  it("widens with negatives when the delta is wider", () => {
    assert.deepEqual(sumSubtract([1], [0, 5]), [1, -5]);
  });
});

describe("sumOf", () => {
  it("sums Zones and Records of mixed metric width", () => {
    const total = sumOf([
      new Zone("col", "AB", 3, [10, 1]),
      new Zone("col", "AC", 2, [20]),
      new Record("col", "ABx", [5, 2, 7]),
    ]);
    assert.equal(total.count, 6);
    assert.deepEqual(total.metrics, [35, 3, 7]);
  });

  it("never aliases a child metrics vector", () => {
    const child = new Zone("col", "AB", 1, [4]);
    const total = sumOf([child]);
    total.metrics[0] = 99;
    assert.deepEqual(child.metrics(), [4]);
  });

  it("is empty for an empty or missing list", () => {
    assert.deepEqual(sumOf([]), { count: 0, metrics: [] });
    assert.deepEqual(sumOf(undefined), { count: 0, metrics: [] });
  });
});
