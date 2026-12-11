// /records: records read and written as IXRB (core/docs/protocol/wire-block.md).
import { peerUrl, requestPeer, waitForRetry } from "./transport.js";
import { MAX_CONTENT_RECORDS } from "./limits.js";
import { RECORDS_CONTENT_TYPE, decodeRecords, encodeRecords } from "../wire/records.js";

function checkLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CONTENT_RECORDS)
    throw new RangeError(`Expected a record limit from 1 to ${MAX_CONTENT_RECORDS}`);
}

/**
 * GET /records?collection&zone: the records under a zone, wherever they are.
 * Binary payloads are views on the answer.
 */
export async function readRecords(protocol, peer, collection, zone, limit, options = {}) {
  checkLimit(limit);
  const { data } = await requestPeer(
    peerUrl(protocol, peer.ip(), peer.port(), "/records", options.gateway),
    options,
    { params: { collection, zone, limit: String(limit) }, timeout: 30000, contentType: RECORDS_CONTENT_TYPE },
  );
  return decodeRecords(data, limit);
}

/**
 * GET /records?collection&zone&mode=local: the records stored at exactly
 * `zone` on this peer's disk. A peer that does not hold the zone answers 409;
 * the error's `response.owner` names the peer that does.
 * @param {{ payloads?: boolean, filters?: Record<string, string> }} [options]
 *   `filters`: the query parameters of core/docs/protocol/query.md
 */
export async function readLocalRecords(protocol, peer, collection, zone, limit, options = {}) {
  checkLimit(limit);
  const params = { ...options.filters, collection, zone, mode: "local", limit: String(limit) };
  if (options.payloads === true) params.payloads = "true";
  const { data } = await requestPeer(
    peerUrl(protocol, peer.ip(), peer.port(), "/records", options.gateway),
    options,
    { params, redirect: "error", contentType: RECORDS_CONTENT_TYPE },
  );
  const records = decodeRecords(data, limit);
  const ids = new Set();
  for (const record of records) {
    if (record.location !== zone || !record.id || ids.has(record.id) || !record.metrics.every(Number.isFinite))
      throw new Error("records: a local read answered a record outside its zone");
    ids.add(record.id);
  }
  return records;
}

async function bytesOf(payload) {
  if (typeof Blob !== "undefined" && payload instanceof Blob) return new Uint8Array(await payload.arrayBuffer());
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  return payload;
}

/**
 * POST /records?collection: write records, and delete those marked `delete`.
 * Payloads may be Blobs. Backpressure (503 with Retry-After) is retried once.
 * @param {import("../wire/records.js").RecordFields[]} records
 * @returns {Promise<{ owner: { name: string, ip: string, port: number } | null }>}
 *   `owner`: the peer that holds the zone, when the node relayed the write
 */
export async function writeRecords(protocol, peer, collection, records, options = {}) {
  const resolved = await Promise.all(
    records.map(async (record) =>
      record.payload === undefined ? record : { ...record, payload: await bytesOf(record.payload) },
    ),
  );
  const body = encodeRecords(resolved);
  const url = peerUrl(protocol, peer.ip(), peer.port(), "/records", options.gateway);
  const send = () =>
    requestPeer(url, options, {
      method: "post",
      params: { collection },
      headers: { "Content-Type": RECORDS_CONTENT_TYPE },
      body,
    });
  let response;
  try {
    response = await send();
  } catch (error) {
    const retryAfter = error?.response?.headers?.["retry-after"];
    if (error?.response?.status !== 503 || !retryAfter) throw error;
    await waitForRetry(Math.max(1, Number(retryAfter)) * 1000, options.signal);
    response = await send();
  }
  return { owner: response.owner };
}
