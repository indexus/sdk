// The public names of the SDK root, frozen before the address algebra moved
// into src/tree. The collection description (tree/description.js) added its
// reading functions. A move must not add, drop or rename one; a wave that retires
// or adds a public name updates this list in the same commit.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as sdk from "../index.js";
import * as tree from "./index.js";

const PUBLIC = [
  "API",
  "DocumentUniverse",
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
  "abelianCount",
  "abelianCountEqual",
  "abelianEqual",
  "abelianMetrics",
  "abelianSubtract",
  "abelianSum",
  "abelianTotal",
  "buildBM25Index",
  "buildIvfIndex",
  "buildCollectionAndSpace",
  "cellOrder",
  "combineValues",
  "contentAssetLocation",
  "debugEnabled",
  "debugLog",
  "decodeDescription",
  "decodeUrl64",
  "descriptionName",
  "documentFilter",
  "encodeFixed",
  "encodeUrl64",
  "exactKnn",
  "exactMaxSim",
  "exactSparseDot",
  "foldInCellOrder",
  "fuseRankings",
  "groupCounts",
  "limitPerGroup",
  "isDirectChild",
  "isTyped",
  "mergeBM25Statistics",
  "histogramQuantile",
  "mergeNumericHistograms",
  "mergeSubtreeFingerprints",
  "numericHistogram",
  "numericFacet",
  "ownerFromHeaders",
  "scalarFacet",
  "numericStats",
  "parent",
  "presenceMasks",
  "selectRecords",
  "setDebug",
  "setDebugSink",
  "zoneKey",
  "topByAttribute",
  "topByAttributes",
  "verifyDescription",
  "walkLocalChildren",
  "zoneKeyID",
];

test("src/index.js exports exactly the names it exported before the tree move", () => {
  assert.deepEqual(Object.keys(sdk).sort(), [...PUBLIC].sort());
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
