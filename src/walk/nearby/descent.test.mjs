/**
 * Nearby.query asks the zone of every selected parent in the same tick.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Zone } from "../../tree/zone.js";
import { query } from "./descent.js";
import { addLocation } from "./expand.js";

function makeHarness({ readZoneImpl } = {}) {
  const nextIndexed = [];
  const loaded = [];
  const selected = [new Zone("demo", "aa", 2), new Zone("demo", "ab", 2)];
  const harness = {
    level: 1,
    spaces: {
      demo: {
        decode: () => [{}, {}],
        dimension: () => ({
          name: () => "gps",
          segmentDistance: () => 0,
          segmentDirection: () => 0,
          ratio: () => 1,
          filterDirection: () => true,
          filterDistance: () => true,
        }),
      },
    },
    options: {
      origins: { gps: {} },
      filters: { gps: {} },
    },
    monitoring: { send() {} },
    network: {
      concurrency: 4,
      async readZone(collection, zone) {
        assert.equal(collection, "demo");
        return readZoneImpl(zone);
      },
    },
    current() {
      return {
        selected: {
          list: selected,
          clear() {
            selected.length = 0;
          },
        },
        loaded: {
          concat(list) {
            loaded.push(...list);
          },
        },
      };
    },
    next() {
      return {
        indexed: {
          add(el) {
            nextIndexed.push(el);
          },
        },
      };
    },
    addLocation,
  };
  harness.query = query.bind(harness);
  return { harness, nextIndexed, loaded };
}

describe("Nearby.query", () => {
  it("asks every selected parent before the first answer", async () => {
    const asked = [];
    let askedAtFirstAnswer = null;
    const childA = new Zone("demo", "aaa", 1);
    const childB = new Zone("demo", "abb", 1);
    childA.locate = () => {};
    childB.locate = () => {};
    const children = new Map([
      ["aa", [childA]],
      ["ab", [childB]],
    ]);

    const { harness, nextIndexed } = makeHarness({
      async readZoneImpl(zone) {
        asked.push(zone);
        await Promise.resolve();
        askedAtFirstAnswer ??= asked.length;
        return children.get(zone);
      },
    });

    await harness.query();
    assert.deepEqual(asked.sort(), ["aa", "ab"]);
    assert.equal(askedAtFirstAnswer, 2);
    assert.equal(nextIndexed.length, 2);
  });
});
