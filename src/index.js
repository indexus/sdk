// The public surface of the SDK, by layer (docs/layers.md): tree, wire, api,
// network, asset, walk, query. The GPU, the map and React have their own
// entry points (./gpu, ./map, ./react, ./map/heat-worker, ./store).

// tree: addresses, spaces, sums and collection descriptions
export {
  ROOT,
  ROUTING_ALPHABET,
  encodeFixed,
  parent,
  isDirectChild,
  zoneKey,
  zoneKeyID,
} from "./tree/alphabet.js";
export { Record } from "./tree/record.js";
export { Zone } from "./tree/zone.js";
export { Collection, buildCollectionAndSpace } from "./tree/collection.js";
export { Space } from "./tree/space.js";
export { Spherical } from "./tree/spherical.js";
export { Linear } from "./tree/linear.js";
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

// wire: IXB2 blocks, IXRB records, IXN1 peers
export { decodeBlocks, BLOCK_CONTENT_TYPE } from "./wire/block.js";
export { decodeRecords, encodeRecords, RECORDS_CONTENT_TYPE } from "./wire/records.js";
export { Peer, decodePeers, encodePeers } from "./wire/peers.js";
export { encodeUrl64, decodeUrl64 } from "./wire/url64.js";

// api: one function per route
export { API } from "./api/index.js";
export { ownerFromHeaders } from "./api/transport.js";

// network: a session with the mesh
export { Network } from "./network/index.js";
export { GatewaySession } from "./network/gateway.js";
export { walkLocalChildren } from "./network/observed.js";
export { setDebug, setDebugSink, debugEnabled, debugLog } from "./network/debug.js";

// asset: verified content assets
export { ContentAssets, contentAssetLocation } from "./asset/index.js";

// walk: the nearest records, ring by ring
export { Nearby } from "./walk/nearby/index.js";

// query: algorithms over the records and blocks a caller read
export { numericFacet, scalarFacet } from "./query/facets.js";
export { groupCounts, limitPerGroup } from "./query/groupCounts.js";
export { numericStats } from "./query/numericStats.js";
export { numericHistogram, mergeNumericHistograms, histogramQuantile } from "./query/numericHistogram.js";
export { fuseRankings } from "./query/fuseRankings.js";
export { presenceMasks } from "./query/presence.js";
export { buildBM25Index, mergeBM25Statistics } from "./query/bm25.js";
export { exactSparseDot } from "./query/exactSparseDot.js";
export { exactMaxSim } from "./query/exactMaxSim.js";
export { buildIvfIndex } from "./query/ivf.js";
export { exactKnn } from "./query/exactKnn.js";
export { topByAttribute, topByAttributes } from "./query/topByAttribute.js";
export { documentFilter } from "./query/documentFilter.js";
export { selectRecords } from "./query/selectRecords.js";
export { DocumentUniverse } from "./query/documentUniverse.js";
export { mergeSubtreeFingerprints } from "./query/subtreeFingerprint.js";
