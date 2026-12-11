import test from "node:test";
import assert from "node:assert/strict";
import { Nearby } from "./index.js";
import { Record } from "../../tree/record.js";
import { Zone } from "../../tree/zone.js";

function fixture(projected, leaves) {
  const emitted = [],
    lookups = [];
  const space = {
    decode: (hash) => [{ hash }],
    dimension: () => ({
      name: () => "gps",
      ratio: () => 1,
      segmentDistance: (_origin, segment) =>
        segment.hash === "@" ? 100 : segment.hash === "a" ? 10 : 1,
      segmentDirection: () => 0,
      filterDirection: () => true,
      filterDistance: () => true,
    }),
  };
  const network = {
    concurrency: 2,
    readZones: async () => new Map([["@", [projected]]]),
    readRecords: async (_c, location) => {
      lookups.push(location);
      return leaves;
    },
  };
  const local = new Nearby(
    { demo: space },
    { cap: 1, step: 1, origins: { gps: {} }, filters: { gps: {} } },
    { send: (rows) => emitted.push(...rows) },
    { send() {} },
    network,
  );
  return { local, emitted, lookups };
}

test("Nearby resolves a binary count=1 proxy before streaming a final record", async () => {
  const proxy = new Record("demo", "a", [1], "a");
  proxy._terminal = false;
  const leaf = new Record("demo", "abcdef", [1], "record-id");
  leaf._terminal = true;
  const f = fixture(proxy, [leaf]);
  await f.local.search();
  assert.deepEqual(f.lookups, ["a"]);
  assert.equal(f.emitted.length, 1);
  assert.equal(f.emitted[0], leaf);
  assert.notEqual(f.emitted[0], proxy);
});

test("Nearby preserves two terminal IDs at the same full location across pages", async () => {
  const zone = new Zone("demo", "a", 2, [2]);
  zone._terminal = false;
  const leaves = ["one", "two"].map((id) => {
    const record = new Record("demo", "abcdef", [1], id);
    record._terminal = true;
    return record;
  });
  const f = fixture(zone, leaves);
  await f.local.search();
  await f.local.search();
  assert.deepEqual(
    f.emitted.map((r) => r._id),
    ["one", "two"],
  );
  assert.ok(f.emitted.every((r) => r._hash === "abcdef" && r._terminal));
});

test("ready pages select only the requested records and preserve ties with changing page sizes",async()=>{
  const zone=new Zone("demo","a",96,[96]);
  const leaves=Array.from({length:96},(_,i)=>{
    const record=new Record("demo","abcdef",[1],String(i));
    record._terminal=true;
    return record;
  });
  const f=fixture(zone,leaves);
  let selected=0, distanceCalls=0;
  f.local.monitoring.send=event=>{
    if(event.state()==="selected" && event.element() instanceof Record) selected++;
  };
  for(const record of leaves){
    const original=record.distance.bind(record);
    record.distance=()=>{distanceCalls++;return original();};
  }
  for(const step of [1,2,4,1,16,32,7,32,32,1]) {
    const before=f.emitted.length;
    f.local.options.step=step;
    selected=distanceCalls=0;
    await f.local.search();
    const available=Math.min(step,leaves.length-before);
    assert.equal(f.emitted.length-before,available);
    assert.equal(selected,available);
    if(before>0) assert.ok(distanceCalls<=step+3,`unexpected re-sort on ready page: ${distanceCalls}`);
  }
  assert.deepEqual(f.emitted,leaves);
  assert.deepEqual(f.lookups,["a"]);
});
