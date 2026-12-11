// /records: records read and written as IXRB (core/docs/protocol/wire-block.md).
import { peerUrl, requestPeer, waitForRetry } from "./transport.js";
import { MAX_CONTENT_RECORDS } from "./limits.js";
import { RECORDS_CONTENT_TYPE, decodeRecords, encodeRecords } from "../wire/records.js";

function checkLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CONTENT_RECORDS)
    throw new RangeError(`Expected a record limit from 1 to ${MAX_CONTENT_RECORDS}`);
}

/**
 * GET /records?collection&zone&limit&mode: with `mode: "routed"` (the
 * default) the records of the zone and below, wherever they are held; with
 * `mode: "local"` the records stored at exactly `zone` on this peer's disk.
 * A peer that does not hold the zone answers a local read with 409, and the
 * error's `response.owner` names the peer that does. Binary payloads are
 * views on the answer.
 * @param {{ mode?: "local" | "routed", limit: number, gateway?: string, signal?: AbortSignal }} options
 */
export async function readRecords(protocol, peer, collection, zone, { mode = "routed", limit, ...options }) {
  checkLimit(limit);
  if (mode !== "local" && mode !== "routed") throw new RangeError(`A record read is local or routed, not ${mode}`);
  const params = { collection, zone, limit: String(limit) };
  if (mode === "local") params.mode = "local";
  const { data } = await requestPeer(
    peerUrl(protocol, peer.ip(), peer.port(), "/records", options.gateway),
    options,
    { params, timeout: 30000, redirect: "error", contentType: RECORDS_CONTENT_TYPE },
  );
  const records = decodeRecords(data, limit);
  if (mode !== "local") return records;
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

/** `X-Indexus-Applied`: how many records of the body the node applied, in order. */
function appliedOf(headers) {
  const applied = Number(headers?.["x-indexus-applied"]);
  return Number.isSafeInteger(applied) && applied >= 0 ? applied : null;
}

/**
 * POST /records?collection: write records, and delete those marked `delete`.
 * Payloads may be Blobs. The node applies them in order and stops at the
 * first refusal; backpressure (503 with Retry-After) is retried once, for the
 * records not applied yet. A failure carries `error.applied`, the records
 * applied before it (null when the node did not say).
 * @param {import("../wire/records.js").RecordFields[]} records
 * @returns {Promise<{ applied: number, owner: { name: string, ip: string, port: number } | null }>}
 *   `owner`: the peer that holds the zone, when the node relayed the write
 */
export async function writeRecords(protocol, peer, collection, records, options = {}) {
  const resolved = await Promise.all(
    records.map(async (record) =>
      record.payload === undefined ? record : { ...record, payload: await bytesOf(record.payload) },
    ),
  );
  const url = peerUrl(protocol, peer.ip(), peer.port(), "/records", options.gateway);
  const send = (batch) =>
    requestPeer(url, options, {
      method: "post",
      params: { collection },
      headers: { "Content-Type": RECORDS_CONTENT_TYPE },
      body: encodeRecords(batch),
    });
  let done = 0;
  try {
    let response;
    try {
      response = await send(resolved);
    } catch (error) {
      const retryAfter = error?.response?.headers?.["retry-after"];
      if (error?.response?.status !== 503 || !retryAfter) throw error;
      done = appliedOf(error.response.headers) ?? 0;
      await waitForRetry(Math.max(1, Number(retryAfter)) * 1000, options.signal);
      response = await send(resolved.slice(done));
    }
    return { applied: done + (appliedOf(response.headers) ?? resolved.length - done), owner: response.owner };
  } catch (error) {
    const applied = appliedOf(error?.response?.headers);
    error.applied = applied === null ? null : done + applied;
    throw error;
  }
}
