import { test } from "node:test";
import assert from "node:assert/strict";
import { newChunk } from "./chunk.js";

test("a chunk is checked bytes", () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const chunk = newChunk({ id: "asset", sha256: "a".repeat(64), bytes });
  assert.equal(chunk.bytes, bytes);
  assert.equal(chunk.byteLength, 4);
  assert.throws(
    () => newChunk({ id: "asset", sha256: "a".repeat(64), bytes: new Float32Array(1) }),
    /chunk bytes/,
  );
  assert.throws(() => newChunk({ id: "", sha256: "a".repeat(64), bytes }), /chunk id/);
  assert.throws(() => newChunk({ id: "asset", sha256: "ZZ", bytes }), /chunk hash/);
});
