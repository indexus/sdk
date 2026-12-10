import assert from "node:assert/strict";
import test from "node:test";
import { API } from "./index.js";
import { RECORDS_CONTENT_TYPE } from "../wire/records.js";

const peer = { ip: () => "127.0.0.1", port: () => 19123 };
const api = new API();
const read = (limit = 1) => api.getDirectRecords("http", peer, "buildings", "ab", limit);
const row = { collection: "buildings", location: "ab", id: "x", metrics: [12] };

// Independent IXRB v2 fixture for the local record contract.
function recordsResponse(rows) {
  const header = Buffer.alloc(12);
  header.write("IXRB");
  header[4] = 2;
  header.writeUInt32LE(rows.length, 8);
  const blocks = [header];
  let offset = header.length;
  for (const { location, id, metrics, payload, binary = false } of rows) {
    const locationBytes = Buffer.byteLength(location);
    const idBytes = Buffer.byteLength(id);
    const meta = Buffer.alloc(18 + locationBytes + idBytes + 8 * metrics.length);
    let at = meta.writeUInt16LE(locationBytes);
    at += meta.write(location, at);
    at = meta.writeUInt16LE(idBytes, at);
    at += meta.write(id, at);
    meta[at] = Number(binary);
    at += 9;
    at = meta.writeUInt8(metrics.length, at);
    for (const metric of metrics) at = meta.writeDoubleLE(metric, at);
    const body = payload === undefined
      ? Buffer.alloc(0)
      : binary ? Buffer.from(payload) : Buffer.from(JSON.stringify(payload));
    meta.writeUInt32LE(body.length, at);
    offset += meta.length;
    const padding = (4 - (offset % 4)) % 4;
    blocks.push(meta, Buffer.alloc(padding), body);
    offset += padding + body.length;
  }
  return new Response(Buffer.concat(blocks), { headers: { "content-type": RECORDS_CONTENT_TYPE } });
}

test("direct records only accept bounded exact-address IXRB answers from the selected peer", async (t) => {
  const replies = [
    [row],
    [],
    [{ ...row, location: "abc" }],
    [row, row],
    [{ ...row, metrics: [Infinity] }],
    [row, { ...row, id: "y" }],
    [{ ...row, id: "\uFEFFx", metrics: [] }],
  ];
  const calls = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "error");
    const target = new URL(url);
    assert.equal(target.origin + target.pathname, "http://127.0.0.1:19123/records/direct");
    assert.equal(target.searchParams.get("collection"), "buildings");
    assert.equal(target.searchParams.get("location"), "ab");
    assert.equal(target.searchParams.get("format"), "binary");
    return recordsResponse(replies.shift());
  });
  await assert.rejects(read(0), RangeError);
  assert.deepEqual(await read(), [row]);
  assert.deepEqual(await read(), []);
  await assert.rejects(read(), /row/);
  await assert.rejects(read(2), /row/);
  await assert.rejects(read(), /row/);
  await assert.rejects(read(), /response/);
  assert.deepEqual(await read(), [{ ...row, id: "\uFEFFx", metrics: [] }]);
  assert.deepEqual(
    calls.mock.calls.map(({ arguments: args }) => new URL(args[0]).searchParams.get("limit")),
    ["1", "1", "1", "2", "1", "1", "1"],
  );
});

test("ownership, unavailable, unsupported and budget errors reach the client without a second request", async (t) => {
  const statuses = [409, 503, 404, 413];
  const calls = t.mock.method(globalThis, "fetch", async () => new Response("", { status: statuses.shift() }));
  for (const status of [...statuses])
    await assert.rejects(read(), error => error.response.status === status);
  assert.equal(calls.mock.callCount(), 4);
});

test("direct reads with payloads decode documents and binary views through IXRB", async (t) => {
  const bytes = Uint8Array.from([0, 0xff, 2]);
  t.mock.method(globalThis, "fetch", (url) => {
    const query = new URL(url).searchParams;
    assert.equal(query.get("payloads"), "true");
    assert.equal(query.get("format"), "binary");
    return recordsResponse([
      { ...row, payload: { title: "hello" } },
      { ...row, id: "y", binary: true, payload: bytes },
    ]);
  });
  const result = await api.getDirectRecords("http", peer, "buildings", "ab", 2, {
    includePayloads: true,
  });
  assert.deepEqual(result, [
    { ...row, payload: { title: "hello" } },
    { ...row, id: "y", binary: true, payload: bytes },
  ]);
});

test("a successful JSON response is rejected without decoding its body", async (t) => {
  t.mock.method(globalThis, "fetch", () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    text: () => assert.fail("unexpected JSON body read"),
  }));
  await assert.rejects(read(), /Expected application\/vnd.indexus.records response/);
});

test("direct IXRB negotiation keeps the JSON owner hint on refusal", async (t) => {
  const contact = { name: "holder", ip: "127.0.0.2", port: 19124 };
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "not owner", contact }, { status: 409 }),
  );
  await assert.rejects(read(), (error) => {
    assert.equal(error.response.status, 409);
    assert.deepEqual(error.response.data.contact, contact);
    return true;
  });
});
