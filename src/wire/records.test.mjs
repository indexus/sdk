// IXRB v4 against the golden files of core/internal/wire/testdata, copied here
// ("Records (IXRB)"): a read, a record of 300 metrics, a write with a delete.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { decodeRecords, encodeRecords } from "./records.js";

const dir = new URL("./testdata/records/", import.meta.url);
const golden = (name) => ({
  body: readFileSync(new URL(`${name}.bin`, dir)),
  want: JSON.parse(readFileSync(new URL(`${name}.json`, dir), "utf8")).decoded,
});
const hex = (bytes) => Buffer.from(bytes ?? []).toString("hex");
const text = (hexText) => Buffer.from(hexText, "hex").toString("utf8");

/** The record a writer gives for one row of a golden file. */
function written(row) {
  const record = { location: row.location, id: row.id, requestId: row.requestId };
  if (row.delete) return { ...record, delete: true };
  record.weight = row.weight;
  record.metrics = row.metrics;
  if (row.binary) record.payload = new Uint8Array(Buffer.from(row.payloadHex, "hex"));
  else if (row.payloadHex) record.payload = JSON.parse(text(row.payloadHex));
  return record;
}

for (const name of ["basic", "wide", "write"]) {
  test(`IXRB ${name}: decodes as the golden file says`, () => {
    const { body, want } = golden(name);
    const records = decodeRecords(body);
    assert.equal(records.length, want.length);
    records.forEach((record, i) => {
      const row = want[i];
      assert.equal(record.location, row.location);
      assert.equal(record.id, row.id);
      assert.equal(record.requestId, row.requestId);
      assert.equal(record.delete, row.delete);
      assert.equal(record.weight, row.weight);
      assert.deepEqual(record.metrics, row.metrics);
      if (row.binary) {
        assert.ok(record.payload instanceof Uint8Array, "binary payloads stay bytes");
        assert.equal(record.payload.buffer, body.buffer, "a view on the body, no copy");
        assert.equal(hex(record.payload), row.payloadHex);
      } else if (row.payloadHex) {
        assert.deepEqual(record.payload, JSON.parse(text(row.payloadHex)));
      } else {
        assert.equal("payload" in record, false);
      }
    });
  });

  test(`IXRB ${name}: encodes byte for byte`, () => {
    const { body, want } = golden(name);
    assert.equal(hex(encodeRecords(want.map(written))), hex(body));
  });
}

test("IXRB: every binary payload is a view at a 4-byte offset of the body", () => {
  const { body } = golden("basic");
  const aligned = new Uint8Array(new ArrayBuffer(body.length));
  aligned.set(body);
  const binary = decodeRecords(aligned.buffer).filter((r) => r.payload instanceof Uint8Array);
  assert.ok(binary.length > 0);
  for (const { payload } of binary) {
    assert.equal(payload.buffer, aligned.buffer, "no copy");
    assert.equal(payload.byteOffset % 4, 0);
  }
});

test("IXRB: a delete writes only its location, id and request id", () => {
  const [record] = decodeRecords(
    encodeRecords([{ location: "7C", id: "x", delete: true, metrics: [1, 2], payload: { a: 1 } }]),
  );
  assert.deepEqual(record, {
    location: "7C",
    id: "x",
    requestId: "",
    delete: true,
    weight: 0,
    metrics: [],
  });
});

test("IXRB: another version, non-zero padding, a limit, truncation and a foreign body are refused", () => {
  // Location "ab", id "c": the payload length ends at 35, one zero, the payload at 36.
  const one = encodeRecords([{ location: "ab", id: "c", payload: Uint8Array.of(1, 2, 3, 4) }]);
  assert.equal(decodeRecords(one)[0].payload.byteOffset, 36);
  one[35] = 7;
  assert.throws(() => decodeRecords(one), /padding/);
  const { body } = golden("write");
  const other = Uint8Array.from(body);
  other[4] = 3;
  assert.throws(() => decodeRecords(other), /version 3/);
  assert.throws(() => decodeRecords(body, 2), /more than the 2 asked/);
  assert.throws(() => decodeRecords(body.subarray(0, body.length - 1)), /truncated/);
  assert.throws(() => decodeRecords(Buffer.concat([body, Buffer.from([0])])), /after the last/);
  assert.throws(() => decodeRecords(Buffer.from("IXB2\0\0\0\0\0\0\0\0")), /not IXRB/);
});
