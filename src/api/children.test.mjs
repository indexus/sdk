import assert from "node:assert/strict";
import test from "node:test";
import { readLocalChildren } from "./children.js";
import { withNode, reply } from "./node.testkit.mjs";

const collection = "Demo000000000000";

test("GET /children: one character per byte, below the zone, and the complete header", async () => {
  const answers = [
    reply(200, { "x-indexus-children-complete": "0" }, "a_-"),
    reply(200, { "x-indexus-children-complete": "1" }, ""),
  ];
  await withNode(
    (req, res) => answers.shift()(req, res),
    async (peer, requests) => {
      assert.deepEqual(await readLocalChildren("http", peer, collection, "@"), {
        children: ["a", "_", "-"],
        complete: false,
      });
      assert.deepEqual(await readLocalChildren("http", peer, collection, "ab"), { children: [], complete: true });
      assert.equal(requests[1].url.pathname, "/children");
      assert.deepEqual(Object.fromEntries(requests[1].url.searchParams), { collection, zone: "ab" });
      assert.equal(requests[1].url.searchParams.get("zone"), "ab");
    },
  );
  await withNode(reply(200, { "x-indexus-children-complete": "0" }, "ab"), async (peer) => {
    assert.deepEqual((await readLocalChildren("http", peer, collection, "x")).children, ["xa", "xb"]);
  });
});

test("a bad request, a repeated or foreign byte, or no complete header is refused", async () => {
  const answers = [
    reply(200, { "x-indexus-children-complete": "0" }, "aa"),
    reply(200, { "x-indexus-children-complete": "0" }, "!"),
    reply(200, {}, "a"),
    reply(503),
  ];
  await withNode(
    (req, res) => answers.shift()(req, res),
    async (peer, requests) => {
      for (const zone of ["", "@a", "x".repeat(17)]) await assert.rejects(readLocalChildren("http", peer, collection, zone));
      await assert.rejects(readLocalChildren("http", peer, "bad", "@"));
      assert.equal(requests.length, 0);
      await assert.rejects(readLocalChildren("http", peer, collection, "@"), /one character/);
      await assert.rejects(readLocalChildren("http", peer, collection, "@"), /one character/);
      await assert.rejects(readLocalChildren("http", peer, collection, "@"), /Complete/);
      await assert.rejects(readLocalChildren("http", peer, collection, "@"), (e) => e.response.status === 503);
    },
  );
});
