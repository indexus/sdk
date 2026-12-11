import test from "node:test";
import assert from "node:assert/strict";

import { Network } from "./index.js";
import { Peer } from "../wire/peers.js";

const BOOT = "AAAAAAAAAAAAAAAA";
const OWNER = "BBBBBBBBBBBBBBBB";
const COLLECTION = "demoCollection00";

function stubApi(answer) {
  const writes = [];
  return {
    writes,
    async ping(_protocol, ip, port) {
      return new Peer(BOOT, [ip], Number(port), ip);
    },
    async writeRecords(_protocol, peer, _collection, records) {
      writes.push([peer.hash(), records.map((record) => record.id)]);
      return answer(peer, records);
    },
  };
}

async function connected(api) {
  const net = new Network({ api, hosts: ["127.0.0.1|21000"], discovery: false });
  await net.whenReady();
  return net;
}

test("a write refused after part of it goes on, for the rest, to the owner the node named", async () => {
  const owner = { name: OWNER, ip: "10.0.0.2", port: 21002 };
  const api = stubApi((peer, records) => {
    if (peer.hash() === BOOT)
      throw Object.assign(new Error("not owner"), { applied: 1, response: { status: 409, owner } });
    return { applied: records.length, owner: null };
  });
  const net = await connected(api);
  const records = ["1", "2", "3"].map((id) => ({ location: "ab", id }));
  assert.deepEqual(await net.writeRecords(COLLECTION, records), { applied: 3 });
  assert.deepEqual(api.writes, [
    [BOOT, ["1", "2", "3"]],
    [OWNER, ["2", "3"]],
  ]);
  assert.equal(net.peers.owner(COLLECTION, "ab").hash(), OWNER, "the owner is remembered");
  assert.equal(net.listPeers().length, 2, "the node that named it stays");
});

test("a relayed write remembers the owner it names; a retried write keeps its request ids", async () => {
  const owner = { name: OWNER, ip: "10.0.0.2", port: 21002 };
  let busy = true;
  const ids = [];
  const api = stubApi((_peer, records) => {
    ids.push(records.map((record) => record.requestId));
    if (busy) {
      busy = false;
      throw Object.assign(new Error("busy"), { response: { status: 503 } });
    }
    return { applied: records.length, owner };
  });
  const net = await connected(api);
  await net.writeRecords(COLLECTION, [{ location: "ab", id: "1" }]);
  assert.equal(ids.length, 2);
  assert.deepEqual(ids[0], ids[1]);
  assert.ok(ids[0][0].length > 0);
  assert.equal(
    net.listPeers().some((peer) => peer.hash === BOOT),
    true,
    "a busy node is not dropped",
  );
  assert.equal(net.peers.owner(COLLECTION, "ab").hash(), OWNER);
});
