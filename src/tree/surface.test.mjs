// The public names of the SDK root, frozen before the address algebra moved
// into src/tree. The collection description (wire/collection.js) added its
// reading functions; the query algorithms have their own entry, ./query. A move must not add, drop or rename one; a wave that retires
// or adds a public name updates this list in the same commit.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as sdk from "../index.js";
import * as query from "../query/index.js";
import * as tree from "./index.js";

const PUBLIC = [
  "API",
  "Collection",
  "ContentAssets",
  "GatewaySession",
  "ROUTING_ALPHABET",
  "Linear",
  "Nearby",
  "Network",
  "Peer",
  "ROOT",
  "Record",
  "Space",
  "Spherical",
  "Zone",
  "BLOCK_CONTENT_TYPE",
  "RECORDS_CONTENT_TYPE",
  "decodeBlocks",
  "decodePeers",
  "decodeRecords",
  "encodePeers",
  "encodeRecords",
  "sumCount",
  "sumCountEqual",
  "sumEqual",
  "sumMetrics",
  "sumSubtract",
  "sumAdd",
  "sumOf",
  "buildCollectionAndSpace",
  "cellOrder",
  "combineValues",
  "contentAssetLocation",
  "debugEnabled",
  "debugLog",
  "decodeDescription",
  "decodeUrl64",
  "descriptionName",
  "encodeFixed",
  "encodeUrl64",
  "foldInCellOrder",
  "isDirectChild",
  "isTyped",
  "mergeSubtreeFingerprints",
  "ownerFromHeaders",
  "parent",
  "setDebug",
  "setDebugSink",
  "zoneKey",
  "verifyDescription",
  "walkChildren",
  "zoneKeyID",
];

const QUERY = [
  "numericFacet",
  "scalarFacet",
  "groupCounts",
  "limitPerGroup",
  "numericStats",
  "numericHistogram",
  "mergeNumericHistograms",
  "histogramQuantile",
  "fuseRankings",
  "presenceMasks",
  "buildBM25Index",
  "mergeBM25Statistics",
  "exactSparseDot",
  "exactMaxSim",
  "buildIvfIndex",
  "exactKnn",
  "topByAttribute",
  "topByAttributes",
  "documentFilter",
  "selectRecords",
  "DocumentUniverse",
];

test("src/index.js exports exactly the names it exported before the tree move", () => {
  assert.deepEqual(Object.keys(sdk).sort(), [...PUBLIC].sort());
});

test("js-indexus-sdk/query exports the query algorithms, and the root none of them", () => {
  assert.deepEqual(Object.keys(query).sort(), [...QUERY].sort());
  for (const name of QUERY) assert.equal(sdk[name], undefined, name);
});

test("the root re-exports the tree implementations, not copies", () => {
  for (const name of [
    "Space",
    "Spherical",
    "Linear",
    "Record",
    "Zone",
    "Collection",
    "ROOT",
    "parent",
    "zoneKeyID",
  ]) {
    assert.equal(sdk[name], tree[name], name);
  }
  assert.equal(sdk.ROUTING_ALPHABET, tree.ROUTING_ALPHABET);
});
