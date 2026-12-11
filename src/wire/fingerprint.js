// The answer of GET /fingerprint (core/docs/protocol/subtree-fingerprint.md):
// 104 bytes, fingerprint, guard, sum (32 each), u64 count, little endian.
import { FINGERPRINT_ALGORITHM } from "../tree/fingerprint.js";

export const FINGERPRINT_BYTES = 104;

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const zero = (bytes) => bytes.every((b) => b === 0);

/**
 * @param {Uint8Array} bytes
 * @returns {{
 *   fingerprint: string,
 *   guard: string,
 *   monoid: { algorithm: string, sum: string, count: string },
 * }} hex tokens
 */
export function decodeFingerprint(bytes) {
  if (bytes.length !== FINGERPRINT_BYTES)
    throw new Error(`fingerprint: ${bytes.length} bytes, not ${FINGERPRINT_BYTES}`);
  const fingerprint = bytes.subarray(0, 32);
  const guard = bytes.subarray(32, 64);
  // An observation carries real tokens: zeros never stand for "unknown".
  if (zero(fingerprint) || zero(guard)) throw new Error("fingerprint: zero tokens in an observation");
  const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(96, true);
  const sum = hex(bytes.subarray(64, 96));
  if (count === 0n && !zero(bytes.subarray(64, 96)))
    throw new Error("fingerprint: an empty subtree with a sum");
  return {
    fingerprint: hex(fingerprint),
    guard: hex(guard),
    monoid: { algorithm: FINGERPRINT_ALGORITHM, sum, count: count.toString() },
  };
}
