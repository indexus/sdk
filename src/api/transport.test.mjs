import { test } from "node:test";
import assert from "node:assert/strict";
import { requestPeer, ownerFromHeaders } from "./transport.js";
import { transientReadFailure } from "../network/helpers.js";
import { withNode, reply } from "./node.testkit.mjs";

test("authorization and custom headers are sent; a deadline aborts the wait", async () => {
  const prior = globalThis.__INDEXUS_BEARER__;
  globalThis.__INDEXUS_BEARER__ = "wire-test";
  try {
    await withNode(
      (req, res) => req.url.pathname !== "/wait" && res.end(),
      async (_peer, requests, url) => {
        await requestPeer(url, {}, { headers: { "X-Test": "kept" } });
        assert.equal(requests[0].headers.authorization, "Bearer wire-test");
        assert.equal(requests[0].headers["x-test"], "kept");
        const error = await requestPeer(url + "/wait", { timeoutMs: 30 }).catch((e) => e);
        assert.equal(error.code, "ECONNABORTED");
        assert.equal(error.response, undefined);
        assert.equal(transientReadFailure(error), true);
      },
    );
  } finally {
    globalThis.__INDEXUS_BEARER__ = prior;
  }
});

test("an error is its status, headers and text/plain reason; 503 is transient, 404 is not", async () => {
  await withNode(
    (req, res) => {
      res.writeHead(req.url.pathname === "/missing" ? 404 : 503, {
        "Retry-After": "7",
        "Content-Type": "text/plain",
      });
      res.end("busy");
    },
    async (_peer, _requests, url) => {
      const busy = await requestPeer(url).catch((e) => e);
      assert.equal(busy.response.status, 503);
      assert.equal(busy.response.headers["retry-after"], "7");
      assert.equal(busy.response.data, "busy");
      assert.equal(transientReadFailure(busy), true);
      const missing = await requestPeer(url + "/missing").catch((e) => e);
      assert.equal(missing.response.status, 404);
      assert.equal(transientReadFailure(missing), false);
    },
  );
});

test("a refused connection rejects without a response and is not transient", async () => {
  const url = await withNode(reply(200), async (_peer, _requests, url) => url);
  const error = await requestPeer(url).catch((e) => e);
  assert.equal(error.code, "ERR_NETWORK");
  assert.equal(error.response, undefined);
  assert.equal(transientReadFailure(error), false);
});

test("a body is bytes, of the type asked; query parameters and the method travel", async () => {
  await withNode(
    (req, res) => {
      res.writeHead(200, { "Content-Type": req.url.pathname === "/json" ? "application/json" : "application/x-test" });
      res.end(Buffer.from([1, 2, 3]));
    },
    async (_peer, requests, url) => {
      const answer = await requestPeer(url + "/p", {}, {
        method: "post",
        params: { near: "x y" },
        body: Uint8Array.of(9),
        contentType: "application/x-test",
      });
      assert.equal(requests[0].method, "POST");
      assert.equal(requests[0].url.search, "?near=x+y");
      assert.deepEqual([...requests[0].body], [9]);
      assert.ok(answer.data instanceof ArrayBuffer);
      assert.deepEqual([...new Uint8Array(answer.data)], [1, 2, 3]);
      await assert.rejects(requestPeer(url + "/json", {}, { contentType: "application/x-test" }), /Expected application\/x-test/);
    },
  );
});

test("the owner headers name the peer that holds a zone, on an answer and on an error", async () => {
  const owner = { "X-Indexus-Owner": "10.0.0.2|21002", "X-Indexus-Owner-Name": "BBBBBBBBBBBBBBBB" };
  await withNode(
    (req, res) => reply(req.url.pathname === "/held" ? 409 : 204, owner)(req, res),
    async (_peer, _requests, url) => {
      const want = { name: "BBBBBBBBBBBBBBBB", ip: "10.0.0.2", port: 21002 };
      assert.deepEqual((await requestPeer(url)).owner, want);
      const error = await requestPeer(url + "/held").catch((e) => e);
      assert.deepEqual(error.response.owner, want);
    },
  );
  assert.equal(ownerFromHeaders({ "x-indexus-owner": "10.0.0.2" }), null);
});

test("a consumer streams the body past the deadline", async () => {
  await withNode(
    (_req, res) => {
      res.writeHead(200);
      res.write("a");
      setTimeout(() => res.end("b"), 60);
    },
    async (_peer, _requests, url) => {
      const { data } = await requestPeer(url, { timeoutMs: 30 }, { consume: (r) => r.text() });
      assert.equal(data, "ab");
    },
  );
});
