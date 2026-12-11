import assert from "node:assert/strict";
import test from "node:test";
import { readLocalFingerprint } from "./fingerprint.js";
import { withNode, reply } from "./node.testkit.mjs";

const collection = "Demo000000000000";
const header = { "x-indexus-fingerprint": "sha256-add256-v1" };

function body(fill, sum = 0, count = 0n) {
  const bytes = Buffer.alloc(104);
  bytes.fill(fill, 0, 64);
  bytes[95] = sum;
  bytes.writeBigUInt64LE(count, 96);
  return bytes;
}

test("GET /fingerprint: tokens and sum in hex, the count as a decimal string", async () => {
  await withNode(reply(200, header, body(0xab, 7, 3n)), async (peer, requests) => {
    const answer = await readLocalFingerprint("http", peer, collection, "a");
    assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), { collection, zone: "a" });
    assert.equal(requests[0].url.pathname, "/fingerprint");
    assert.equal(answer.fingerprint, "ab".repeat(32));
    assert.equal(answer.guard, "ab".repeat(32));
    assert.deepEqual(answer.monoid, { algorithm: "sha256-add256-v1", sum: "0".repeat(62) + "07", count: "3" });
  });
});

test("204 is no observation; zero tokens, a short body or another algorithm is refused", async () => {
  const answers = [
    reply(204),
    reply(200, header, body(0)),
    reply(200, header, Buffer.alloc(32)),
    reply(200, {}, body(1)),
    reply(200, header, body(1, 5, 0n)),
  ];
  await withNode(
    (req, res) => answers.shift()(req, res),
    async (peer) => {
      const probe = () => readLocalFingerprint("http", peer, collection, "@");
      assert.equal(await probe(), null);
      await assert.rejects(probe(), /zero tokens/);
      await assert.rejects(probe(), /32 bytes/);
      await assert.rejects(probe(), /not sha256-add256-v1/);
      await assert.rejects(probe(), /empty subtree/);
    },
  );
});
