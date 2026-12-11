// The content summary of a subtree (core/docs/protocol/subtree-fingerprint.md):
// a sum modulo 2^256 of the records' hashes and their count, an abelian sum
// like the others of this layer (sum.js).

export const FINGERPRINT_ALGORITHM = "sha256-add256-v1";

const MAX_COUNT = (1n << 64n) - 1n;

function checkSummary(part) {
  const sum = part?.sum;
  const count = part?.count;
  const sumOk = typeof sum === "string" && sum.length === 64 && !/[^a-f0-9]/.test(sum);
  const countOk =
    typeof count === "string" &&
    count.length > 0 &&
    count.length <= 20 &&
    !/[^0-9]/.test(count) &&
    (count.length === 1 || count[0] !== "0");
  if (part?.algorithm !== FINGERPRINT_ALGORITHM || !sumOk || !countOk)
    throw new TypeError(`Expected a ${FINGERPRINT_ALGORITHM} content summary`);
}

/**
 * Folds the content summaries of known disjoint observations. Coverage,
 * authority and the read guard remain properties of each probe.
 * @param {{ algorithm: string, sum: string, count: string }[]} parts
 */
export function mergeSubtreeFingerprints(parts) {
  let sum = 0n;
  let count = 0n;
  for (const part of parts) {
    checkSummary(part);
    const term = BigInt("0x" + part.sum);
    if (part.count === "0" && term !== 0n) throw new TypeError("Expected the empty subtree sum");
    count += BigInt(part.count);
    if (count > MAX_COUNT) throw new RangeError("Subtree record count overflow");
    sum = BigInt.asUintN(256, sum + term);
  }
  return {
    algorithm: FINGERPRINT_ALGORITHM,
    sum: sum.toString(16).padStart(64, "0"),
    count: count.toString(),
  };
}
