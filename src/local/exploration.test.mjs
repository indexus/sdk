/**
 * Local.query reads the zones of every selected parent in one readZones wave.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Zone } from "../tree/zone.js";
import { query } from "./exploration.js";
import { addLocation } from "./observer.js";

function makeHarness({ readZonesImpl } = {}) {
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
      getConcurrency: () => 4,
      async readZones(collection, hashes) {
        assert.equal(collection, "demo");
        return readZonesImpl(hashes);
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

describe("Local.query", () => {
  it("reads all selected parents in one readZones call", async () => {
    let calls = 0;
    const childA = new Zone("demo", "aaa", 1);
    const childB = new Zone("demo", "abb", 1);
    childA.locate = () => {};
    childB.locate = () => {};

    const { harness, nextIndexed } = makeHarness({
      readZonesImpl(hashes) {
        calls += 1;
        assert.deepEqual([...hashes].sort(), ["aa", "ab"]);
        return new Map([
          ["aa", [childA]],
          ["ab", [childB]],
        ]);
      },
    });

    await harness.query();
    assert.equal(calls, 1);
    assert.equal(nextIndexed.length, 2);
  });
});
