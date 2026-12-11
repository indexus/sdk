// js-indexus-sdk/query: algorithms over the records and blocks a caller read
// (facets, histograms, BM25, vector search, selections). No I/O.
export { numericFacet, scalarFacet } from "./facets.js";
export { groupCounts, limitPerGroup } from "./groupCounts.js";
export { numericStats } from "./numericStats.js";
export { numericHistogram, mergeNumericHistograms, histogramQuantile } from "./numericHistogram.js";
export { fuseRankings } from "./fuseRankings.js";
export { presenceMasks } from "./presence.js";
export { buildBM25Index, mergeBM25Statistics } from "./bm25.js";
export { exactSparseDot } from "./exactSparseDot.js";
export { exactMaxSim } from "./exactMaxSim.js";
export { buildIvfIndex } from "./ivf.js";
export { exactKnn } from "./exactKnn.js";
export { topByAttribute, topByAttributes } from "./topByAttribute.js";
export { documentFilter } from "./documentFilter.js";
export { selectRecords } from "./selectRecords.js";
export { DocumentUniverse } from "./documentUniverse.js";
