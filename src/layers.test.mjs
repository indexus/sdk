// The layers of docs/layers.md: a source file imports only from its own
// layer and the layers before it, and only by relative paths. Tests and
// testkits may reach further (a network test builds IXB2 with the store's
// encoder); the production graph may not.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = dirname(fileURLToPath(import.meta.url));

/** In order: a layer may import the layers before it. */
const LAYERS = [
  "tree",
  "wire",
  "api",
  "store",
  "network",
  "asset",
  "walk",
  "query",
  "heat",
  "gpu",
  "map",
  "react",
];
/** The package entry points are edges: they may import every layer. */
const EDGE_FILES = new Set(["index.js"]);

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "testdata" ? [] : sources(path);
    return /\.(js|mjs)$/.test(entry.name) && !/\.test\.|testkit/.test(entry.name) ? [path] : [];
  });
}

const layerOf = (path) => relative(SRC, path).split("/")[0];

test("every directory of src is a layer", () => {
  const dirs = readdirSync(SRC, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
  assert.deepEqual(dirs.sort(), [...LAYERS].sort());
});

test("a layer imports only itself and the layers before it, by relative paths", () => {
  const wrong = [];
  for (const file of sources(SRC)) {
    const from = layerOf(file);
    const text = readFileSync(file, "utf8");
    for (const [, spec] of text.matchAll(
      /(?:^|\s)(?:import|export)\s[^"';]*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/gm,
    )) {
      if (!spec) continue;
      if (spec === "js-indexus-sdk" || spec.startsWith("js-indexus-sdk/")) {
        wrong.push(`${relative(SRC, file)} imports the package by name`);
        continue;
      }
      if (!spec.startsWith(".")) continue;
      const to = layerOf(resolve(dirname(file), spec));
      if (EDGE_FILES.has(from) || to === from) continue;
      if (LAYERS.indexOf(to) < 0 || LAYERS.indexOf(to) > LAYERS.indexOf(from))
        wrong.push(`${relative(SRC, file)} (${from}) imports ${spec} (${to})`);
    }
  }
  assert.deepEqual(wrong, []);
});
