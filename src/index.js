// The public surface of the SDK, by layer (docs/layers.md): tree, wire, api,
// network, asset, walk. The query algorithms, the GPU, the map and React have
// their own entry points (./query, ./gpu, ./map, ./react, ./map/heat-worker,
// ./store).

// tree: addresses, spaces, sums and the algebra of typed columns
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
  sumCount,
  sumMetrics,
  sumEqual,
  sumCountEqual,
  sumAdd,
  sumSubtract,
  sumOf,
} from "./tree/sum.js";
export { isTyped, cellOrder, combineValues, foldInCellOrder } from "./tree/algebra.js";
export { mergeSubtreeFingerprints } from "./tree/fingerprint.js";

// wire: IXB2 blocks, IXRB records, IXN1 peers, IXC1 collection descriptions
export { decodeBlocks, BLOCK_CONTENT_TYPE } from "./wire/block.js";
export { decodeRecords, encodeRecords, RECORDS_CONTENT_TYPE } from "./wire/records.js";
export { Peer, decodePeers, encodePeers } from "./wire/peers.js";
export { encodeUrl64, decodeUrl64 } from "./wire/url64.js";
export { decodeDescription, descriptionName, verifyDescription } from "./wire/collection.js";

// api: one function per route
export { API } from "./api/index.js";
export { ownerFromHeaders } from "./api/transport.js";

// network: a session with the mesh
export { Network } from "./network/index.js";
export { GatewaySession } from "./network/gateway.js";
export { walkChildren } from "./network/observed.js";
export { setDebug, setDebugSink, debugEnabled, debugLog } from "./network/debug.js";

// asset: verified content assets
export { ContentAssets, contentAssetLocation } from "./asset/index.js";

// walk: the nearest records, ring by ring
export { Nearby } from "./walk/nearby/index.js";
