import assert from "node:assert/strict";
import { File } from "node:buffer";
import test from "node:test";

import { addItem } from "./addItem.js";

test("addItem sends byte views and files as raw IXF1 and preserves JSON values", async (t) => {
  const peer = { ip: () => "127.0.0.1", port: () => 19123 };
  const writes = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).pathname, "/item");
    if (init.body instanceof Blob) {
      assert.equal(init.headers["Content-Type"], "application/x-indexus-ixf1");
      const frame = Buffer.from(await init.body.arrayBuffer());
      assert.equal(frame.toString("ascii", 0, 4), "IXF1");
      const at = 8 + frame.readUInt32LE(4);
      assert.equal(frame.length, at + 4 + frame.readUInt32LE(at));
      writes.push([JSON.parse(frame.subarray(8, at)).item, frame.subarray(at + 4)]);
    } else {
      writes.push([JSON.parse(init.body).item]);
    }
    return new Response(null, { status: 204 });
  });
  const put = (payload) => addItem("http", peer, "buildings", "@", "ab", [1], "id", { payload });
  const buffer = Buffer.alloc(32772, 0x80);
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset + 1, 32770);
  await put(bytes);
  await put(new Uint8Array());
  class UnreadFile extends File {
    arrayBuffer() {
      throw new Error("the SDK must pass the file directly to Blob");
    }
  }
  await put(new UnreadFile([bytes], "payload.bin"));
  await put(new Blob());
  await put({ text: "é" });
  await put(undefined);
  assert.equal(writes[0][0].binary, true);
  assert.equal(writes[0][0].payload, undefined);
  assert.deepEqual(writes[0][1], Buffer.from(bytes));
  assert.equal(writes[1][0].binary, true);
  assert.equal(writes[1][1].length, 0);
  assert.equal(writes[2][0].binary, true);
  assert.deepEqual(writes[2][1], Buffer.from(bytes));
  assert.equal(writes[3][0].binary, true);
  assert.equal(writes[3][1].length, 0);
  assert.equal(writes[4][0].binary, undefined);
  assert.deepEqual(writes[4][0].payload, { text: "é" });
  assert.equal(writes[5][0].payload, undefined);
});
