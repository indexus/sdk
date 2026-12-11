// Entities — the vocabulary of go-indexus-core: a Collection holds Zones of
// Records, each addressed by a location in the Space the collection declares.
export { Record } from "./tree/record.js";
export { Zone } from "./tree/zone.js";
export { Collection } from "./tree/collection.js";
export { Space } from "./tree/space.js";
export {
  abelianCount,
  abelianMetrics,
  abelianEqual,
  abelianCountEqual,
  abelianSum,
  abelianSubtract,
  abelianTotal,
} from "./tree/abelian.js";
export {
  decodeDescription,
  descriptionName,
  verifyDescription,
  isTyped,
  cellOrder,
  combineValues,
  foldInCellOrder,
} from "./tree/description.js";

// Read modes. Both go through Network (same readZones / zone-cache code path).
// Sharing one live Network+cache only holds when both hold the same instance;
// dashboard Nearby (main) and Aggregate (worker) each construct their own.
export { Nearby } from "./walk/nearby/index.js"; // Nearby — nearest records, ring by ring

// Networking
export { Peer } from "./wire/peers.js";
export { Network } from "./network/index.js";

// Wire
export { decodeBlocks, BLOCK_CONTENT_TYPE } from "./wire/block.js";
export { decodeRecords, encodeRecords, RECORDS_CONTENT_TYPE } from "./wire/records.js";
export { decodePeers, encodePeers } from "./wire/peers.js";

// API
export { API } from "./api/index.js";

// Dimensions
export { Spherical } from "./tree/spherical.js";
export { Linear } from "./tree/linear.js";

// Read-path diagnostics — off unless switched on (see network/debug.js).
export { setDebug, setDebugSink, debugEnabled, debugLog } from "./network/debug.js";

// Location algebra
export {
  ROOT,
  LOCATION_ALPHABET,
  encodeFixed,
  parent,
  isDirectChild,
  zoneKey,
  zoneKeyID,
} from "./tree/alphabet.js";
export { encodeUrl64, decodeUrl64 } from "./wire/url64.js";

// Thread-local runtime factories (safe to call inside browser workers).
export { buildCollectionAndSpace } from "./tree/collection.js";

export { ContentAssets, contentAssetLocation } from "./asset/index.js";
export { GatewaySession } from "./network/gateway.js";
export { numericFacet, scalarFacet } from "./query/facets.js";
export { groupCounts, limitPerGroup } from "./query/groupCounts.js";
export { numericStats } from "./query/numericStats.js";

export { fuseRankings } from "./query/fuseRankings.js";

// Presence of vocabulary values in covered IXB2 rows.
export { presenceMasks } from "./query/presence.js";
export { buildBM25Index, mergeBM25Statistics } from "./query/bm25.js";
export { exactSparseDot } from "./query/exactSparseDot.js";
export { exactMaxSim } from "./query/exactMaxSim.js";
export { buildIvfIndex } from "./query/ivf.js";
export { exactKnn } from "./query/exactKnn.js";
export { topByAttribute, topByAttributes } from "./query/topByAttribute.js";
export { documentFilter } from "./query/documentFilter.js";
export { selectRecords } from "./query/selectRecords.js";

export { walkLocalChildren } from "./walk/walkLocalChildren.js";
export { numericHistogram, mergeNumericHistograms, histogramQuantile } from "./query/numericHistogram.js";

export { DocumentUniverse } from "./query/documentUniverse.js";
export { mergeSubtreeFingerprints } from "./query/subtreeFingerprint.js";
