import assert from "node:assert/strict";
import test from "node:test";
import { ping, neighbors } from "./peers.js";
import { encodePeers } from "../wire/peers.js";
import { withNode, reply } from "./node.testkit.mjs";

const contact = (name, ip = "10.0.0.9") => ({ name, scheme: "http", port: 21000, ip, ips: [ip], cert: "" });
const self = contact("AAAAAAAAAAAAAAAA");

test("POST /peers without a body: the node, dialled where it answered", async () => {
  await withNode(reply(200, {}, encodePeers({ clientReady: true, contacts: [self] })), async (peer, requests) => {
    const node = await ping("http", "127.0.0.1", peer.port());
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url.pathname, "/peers");
    assert.equal(requests[0].body.length, 0);
    assert.equal(node.hash(), self.name);
    assert.equal(node.ip(), "127.0.0.1");
    assert.equal(node.port(), 21000);
  });
});

test("GET /peers?near: the neighbors after the node itself", async () => {
  const answer = encodePeers({ contacts: [self, contact("BBBBBBBBBBBBBBBB"), contact("CCCCCCCCCCCCCCCC", "")] });
  await withNode(reply(200, {}, answer), async (peer, requests) => {
    const near = await neighbors("http", peer, "AAAA");
    assert.equal(requests[0].url.search, "?near=AAAA");
    assert.deepEqual(near.map((p) => [p.hash(), p.ip()]), [
      ["BBBBBBBBBBBBBBBB", "10.0.0.9"],
      ["CCCCCCCCCCCCCCCC", "127.0.0.1"],
    ]);
  });
});
