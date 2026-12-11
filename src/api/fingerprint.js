// GET /fingerprint: the fingerprint of a zone's subtree on this peer
// (core/docs/protocol/subtree-fingerprint.md). 104 bytes: fingerprint, guard,
// sum (32 each), u64 count.
import { checkLocation, checkName } from "../tree/alphabet.js";
import { peerUrl, requestPeer } from "./transport.js";

export const FINGERPRINT_ALGORITHM = "sha256-add256-v1";
const BYTES = 104;

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const zero = (bytes) => bytes.every((b) => b === 0);

/**
 * @returns {Promise<{
 *   fingerprint: string,
 *   guard: string,
 *   monoid: { algorithm: string, sum: string, count: string },
 * } | null>} hex tokens; null when the peer has no observation (204)
 */
export async function readLocalFingerprint(protocol, peer, collection, zone, options = {}) {
  checkName(collection);
  checkLocation(zone);
  const { status, headers, data } = await requestPeer(
    peerUrl(protocol, peer.ip(), peer.port(), "/fingerprint", options.gateway),
    options,
    { params: { collection, zone }, redirect: "error" },
  );
  if (status === 204) return null;
  if (headers["x-indexus-fingerprint"] !== FINGERPRINT_ALGORITHM)
    throw new Error(`fingerprint: not ${FINGERPRINT_ALGORITHM}`);
  const bytes = new Uint8Array(data);
  if (bytes.length !== BYTES) throw new Error(`fingerprint: ${bytes.length} bytes, not ${BYTES}`);
  const fingerprint = bytes.subarray(0, 32);
  const guard = bytes.subarray(32, 64);
  // A 200 carries real tokens: zeros never stand for "unknown".
  if (zero(fingerprint) || zero(guard)) throw new Error("fingerprint: zero tokens in an observation");
  const count = new DataView(data).getBigUint64(96, true);
  const sum = hex(bytes.subarray(64, 96));
  if (count === 0n && !zero(bytes.subarray(64, 96))) throw new Error("fingerprint: an empty subtree with a sum");
  return {
    fingerprint: hex(fingerprint),
    guard: hex(guard),
    monoid: { algorithm: FINGERPRINT_ALGORITHM, sum, count: count.toString() },
  };
}
