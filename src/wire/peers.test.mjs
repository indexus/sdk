// IXN1 against a golden file built from core/docs/protocol/http.md ("IXN1 peers").
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { contactPeer, decodePeers, encodePeers } from "./peers.js";

const dir = new URL("./testdata/peers/", import.meta.url);
const body = readFileSync(new URL("basic.bin", dir));
const want = JSON.parse(readFileSync(new URL("basic.json", dir), "utf8"));

test("IXN1 basic: decodes as the golden file says", () => {
  assert.deepEqual(decodePeers(body), want);
});

test("IXN1 basic: encodes byte for byte", () => {
  assert.equal(Buffer.from(encodePeers(want)).toString("hex"), body.toString("hex"));
});

test("IXN1: a contact is a Peer dialled at its ip", () => {
  const peer = contactPeer(want.contacts[0]);
  assert.equal(peer.hash(), want.contacts[0].name);
  assert.equal(peer.ip(), want.contacts[0].ip);
  assert.equal(peer.port(), want.contacts[0].port);
  assert.deepEqual(peer.ips(), want.contacts[0].ips);
});

test("IXN1: another version, truncation and trailing bytes are refused", () => {
  const other = Uint8Array.from(body);
  other[4] = 2;
  assert.throws(() => decodePeers(other), /version 2/);
  assert.throws(() => decodePeers(body.subarray(0, body.length - 1)), /truncated/);
  assert.throws(() => decodePeers(Buffer.concat([body, Buffer.from([0])])), /after the last/);
  assert.throws(() => decodePeers(Buffer.from("IXRB\0\0\0\0\0\0\0\0")), /not IXN1/);
  assert.deepEqual(decodePeers(encodePeers({ contacts: [] })), { clientReady: false, contacts: [] });
});
