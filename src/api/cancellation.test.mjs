import { test } from "node:test";
import assert from "node:assert/strict";
import { API } from "./index.js";
import { withNode } from "./node.testkit.mjs";

const api = new API();
const requests = [
  ["ping", (peer, options) => api.ping("http", peer.ip(), peer.port(), options)],
  ["neighbors", (peer, options) => api.neighbors("http", peer, "AAAA", options)],
  ["readBlocks", (peer, options) => api.readBlocks("http", peer, "collection", ["a"], options)],
  ["readRecords", (peer, options) => api.readRecords("http", peer, "collection", "a", { limit: 1, ...options })],
  [
    "readRecords mode=local",
    (peer, options) => api.readRecords("http", peer, "collection", "a", { mode: "local", limit: 1, ...options }),
  ],
  [
    "writeRecords",
    (peer, options) => api.writeRecords("http", peer, "collection", [{ location: "a", id: "id" }], options),
  ],
  ["readLocalChildren", (peer, options) => api.readLocalChildren("http", peer, "Demo000000000000", "a", options)],
  ["readLocalFingerprint", (peer, options) => api.readLocalFingerprint("http", peer, "Demo000000000000", "a", options)],
];

for (const [name, read] of requests)
  test(`${name}: an abort closes the HTTP request`, async () => {
    let started, closed;
    const start = new Promise((resolve) => (started = resolve));
    const stop = new Promise((resolve) => (closed = resolve));
    await withNode(
      (_req, res) => {
        res.on("close", closed);
        started();
      },
      async (peer) => {
        const controller = new AbortController();
        const rejected = assert.rejects(read(peer, { signal: controller.signal }), { code: "ERR_CANCELED" });
        await start;
        controller.abort();
        await rejected;
        let timer;
        await Promise.race([
          stop,
          new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("request left open")), 1000))),
        ]).finally(() => clearTimeout(timer));
      },
    );
  });
