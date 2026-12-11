import assert from "node:assert/strict";
import { File } from "node:buffer";
import test from "node:test";

import { readRecords, writeRecords } from "./records.js";
import { RECORDS_CONTENT_TYPE, decodeRecords, encodeRecords } from "../wire/records.js";
import { withNode, reply } from "./node.testkit.mjs";

const ixrb = (records) => reply(200, { "content-type": RECORDS_CONTENT_TYPE }, encodeRecords(records));
const row = { location: "ab", id: "x", metrics: [12] };
const read = { requestId: "", delete: false, weight: 0 };

test("GET /records reads a zone with a limit; binary payloads are views", async () => {
  const bytes = Uint8Array.of(0, 0xff, 2);
  await withNode(ixrb([row, { ...row, id: "y", payload: bytes }]), async (peer, requests) => {
    const records = await readRecords("http", peer, "buildings", "a", { limit: 10 });
    assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), {
      collection: "buildings",
      zone: "a",
      limit: "10",
    });
    assert.deepEqual(records, [
      { ...read, ...row },
      { ...read, ...row, id: "y", payload: records[1].payload },
    ]);
    assert.deepEqual([...records[1].payload], [...bytes]);
    await assert.rejects(readRecords("http", peer, "buildings", "a", { limit: 1 }), /more than the 1 asked/);
    await assert.rejects(readRecords("http", peer, "buildings", "a", { limit: 0 }), RangeError);
  });
});

test("GET /records?mode=local accepts only the records of its zone", async () => {
  const replies = [[row], [], [{ ...row, location: "abc" }], [row, row], [{ ...row, metrics: [Infinity] }]];
  await withNode(
    (req, res) => ixrb(replies.shift())(req, res),
    async (peer, requests) => {
      const local = () => readRecords("http", peer, "buildings", "ab", { mode: "local", limit: 2 });
      assert.deepEqual(await local(), [{ ...read, ...row }]);
      assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), {
        collection: "buildings",
        zone: "ab",
        limit: "2",
        mode: "local",
      });
      assert.deepEqual(await local(), []);
      for (let i = 0; i < 3; i++) await assert.rejects(local(), /outside its zone/);
    },
  );
});

test("a 409 of a local read names the owner; other refusals reach the caller as they are", async () => {
  const statuses = [409, 503, 413];
  await withNode(
    (req, res) =>
      reply(statuses.shift(), {
        "content-type": "text/plain",
        "x-indexus-owner": "127.0.0.2|19124",
        "x-indexus-owner-name": "BBBBBBBBBBBBBBBB",
      }, "not owner")(req, res),
    async (peer) => {
      const error = await readRecords("http", peer, "buildings", "ab", { mode: "local", limit: 1 }).catch((e) => e);
      assert.equal(error.response.status, 409);
      assert.equal(error.response.data, "not owner");
      assert.deepEqual(error.response.owner, { name: "BBBBBBBBBBBBBBBB", ip: "127.0.0.2", port: 19124 });
      for (const status of [503, 413])
        await assert.rejects(readRecords("http", peer, "buildings", "ab", { mode: "local", limit: 1 }), (e) => e.response.status === status);
    },
  );
});

test("POST /records sends one IXRB body: bytes, files, JSON values and deletes", async () => {
  const bytes = new Uint8Array(Buffer.alloc(32772, 0x80).buffer, 1, 32770);
  await withNode(reply(204), async (peer, requests) => {
    const { owner, applied } = await writeRecords("http", peer, "buildings", [
      { location: "ab", id: "1", metrics: [1], payload: bytes },
      { location: "ab", id: "2", payload: new File([bytes], "payload.bin") },
      { location: "ab", id: "3", payload: new Blob() },
      { location: "ab", id: "4", weight: 2, payload: { text: "é" } },
      { location: "ab", id: "5", requestId: "r", delete: true },
    ]);
    assert.equal(owner, null);
    assert.equal(applied, 5, "a node that does not say applied all of it");
    const [request] = requests;
    assert.equal(request.method, "POST");
    assert.equal(request.url.pathname + request.url.search, "/records?collection=buildings");
    assert.equal(request.headers["content-type"], RECORDS_CONTENT_TYPE);
    const sent = decodeRecords(request.body);
    assert.deepEqual([...sent[0].payload], [...bytes]);
    assert.deepEqual([...sent[1].payload], [...bytes]);
    assert.equal(sent[2].payload.length, 0);
    assert.deepEqual(sent[3].payload, { text: "é" });
    assert.equal(sent[3].weight, 2);
    assert.deepEqual(sent[4], { location: "ab", id: "5", requestId: "r", delete: true, weight: 0, metrics: [] });
  });
});

test("a relayed write names the owner; backpressure is retried once, for the records not applied", async () => {
  const answers = [
    reply(503, { "retry-after": "1", "x-indexus-applied": "1" }),
    reply(204, {
      "x-indexus-owner": "127.0.0.2|19124",
      "x-indexus-owner-name": "BBBBBBBBBBBBBBBB",
      "x-indexus-applied": "1",
    }),
  ];
  await withNode(
    (req, res) => answers.shift()(req, res),
    async (peer, requests) => {
      const records = [{ location: "ab", id: "1" }, { location: "ab", id: "2" }];
      const { owner, applied } = await writeRecords("http", peer, "buildings", records);
      assert.equal(requests.length, 2);
      assert.deepEqual(decodeRecords(requests[1].body).map((r) => r.id), ["2"]);
      assert.equal(applied, 2);
      assert.deepEqual(owner, { name: "BBBBBBBBBBBBBBBB", ip: "127.0.0.2", port: 19124 });
    },
  );
});

test("a refused write says how many records it applied before the refusal", async () => {
  await withNode(reply(409, { "x-indexus-applied": "2" }, "conflict"), async (peer) => {
    const records = [1, 2, 3].map((id) => ({ location: "ab", id: String(id) }));
    const error = await writeRecords("http", peer, "buildings", records).catch((e) => e);
    assert.equal(error.response.status, 409);
    assert.equal(error.applied, 2);
  });
});

test("cancelling write backpressure never sends the retry", async () => {
  await withNode(reply(503, { "retry-after": "60" }), async (peer, requests) => {
    const controller = new AbortController();
    const pending = writeRecords("http", peer, "buildings", [{ location: "a", id: "x", delete: true }], {
      signal: controller.signal,
    });
    const rejected = assert.rejects(pending, { code: "ERR_CANCELED" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    await rejected;
    assert.equal(requests.length, 1);
  });
});
