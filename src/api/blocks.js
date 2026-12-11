// GET /blocks: the sums of the children of zones, as IXB2 blocks
// (core/docs/protocol/wire-block.md). Redirects come in their own section.
import { peerUrl, requestPeer } from "./transport.js";
import { BLOCK_CONTENT_TYPE, decodeBlocks } from "../wire/block.js";
import { encodeUrl64 } from "../utilities/url64.js";
import { readMetricsOption } from "../network/helpers.js";

function ingressFromHeaders(headers) {
  const name = headers["x-indexus-ingress-name"];
  const ip = headers["x-indexus-ingress-ip"];
  const port = Number(headers["x-indexus-ingress-port"]);
  if (!name || !ip || !(port > 0)) return null;
  return { name, ip, port };
}

// Resource Timing also measures chunked compressed responses, which have no
// Content-Length. Never attribute an older request's size to the current one.
export function responseWireBytes(headers, timings = [], startedAt = 0) {
  const entry = timings.findLast((entry) => entry.startTime >= startedAt && entry.encodedBodySize > 0);
  if (entry) return entry.encodedBodySize;
  const size = Number(headers?.["content-length"]);
  return Number.isFinite(size) && size >= 0 ? size : NaN;
}

/**
 * @param {string} protocol
 * @param {import("../wire/peers.js").Peer} peer
 * @param {string} collection
 * @param {string[]} zones
 * @param {{
 *   deep?: boolean,
 *   refresh?: boolean,
 *   mode?: "local",
 *   via?: string[],
 *   routingKey?: Uint8Array,
 *   metrics?: string,
 *   gateway?: string,
 *   signal?: AbortSignal,
 * }} [options] `metrics`: "f32", "f64", or with the columns to send, "f32;0,13,14"
 * @returns {Promise<{
 *   buffer: ArrayBuffer | null,
 *   blocks: import("../wire/block.js").RowsBlock[],
 *   redirects: import("../wire/block.js").Redirect[],
 *   unresolved?: string[],
 *   columns?: number[] | null,
 *   ingress: { name: string, ip: string, port: number } | null,
 *   bytes?: number,
 *   wireBytes?: number,
 *   rows?: number,
 * }>} `buffer` is the whole body, alone in its ArrayBuffer so it can be
 *   transferred; `blocks` are views on it.
 */
export async function readBlocks(protocol, peer, collection, zones, options = {}) {
  const asked = Array.isArray(zones) ? zones.map((z) => String(z).trim()).filter(Boolean) : [];
  if (asked.length === 0) return { buffer: null, blocks: [], redirects: [], unresolved: [], ingress: null };

  const params = new URLSearchParams({ collection, zone: asked.join(",") });
  if (options.deep) params.set("deep", "true");
  if (options.refresh) params.set("refresh", "true");
  if (options.mode) params.set("mode", options.mode);
  const { width, columns } = readMetricsOption(options.metrics);
  if (width === "f64") params.set("metrics", "f64");
  if (columns) params.set("columns", columns.join(","));
  const via = (options.via ?? []).filter(Boolean).join(",");
  if (via) params.set("via", via);
  const url = `${peerUrl(protocol, peer.ip(), peer.port(), "/blocks", options.gateway)}?${params}`;

  const headers = {};
  if (options.routingKey instanceof Uint8Array && options.routingKey.length > 0) {
    headers["X-Indexus-Routing-Key"] = encodeUrl64(options.routingKey);
  }
  const startedAt = globalThis.performance?.now?.() ?? 0;
  const response = await requestPeer(url, options, { headers, contentType: BLOCK_CONTENT_TYPE });
  // Present only when the node sent an unchunked body: with gzip it is the
  // compressed size, what the link carried; `bytes` is the decoded body.
  const timings = globalThis.performance?.getEntriesByName?.(url) ?? [];
  const wireBytes = responseWireBytes(response.headers, timings, startedAt);
  const buffer = response.data;
  const { blocks, redirects, unresolved, columns: sent } = decodeBlocks(buffer);
  const rows = blocks.reduce((sum, block) => sum + block.n, 0);
  return {
    buffer,
    blocks,
    redirects,
    unresolved,
    columns: sent,
    ingress: ingressFromHeaders(response.headers),
    bytes: buffer.byteLength,
    wireBytes: buffer.byteLength ? wireBytes : 0,
    rows,
  };
}
