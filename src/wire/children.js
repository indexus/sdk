// The answer of GET /children: the last character of every child of a zone
// held on one peer, one byte each.
import { ROUTING_ALPHABET, ROOT } from "../tree/alphabet.js";

/**
 * @param {Uint8Array} bytes
 * @param {string} zone the zone asked
 * @returns {string[]} the child locations
 */
export function decodeChildren(bytes, zone) {
  const chars = new Set(String.fromCharCode(...bytes));
  if (chars.size !== bytes.length || [...chars].some((c) => !ROUTING_ALPHABET.includes(c)))
    throw new Error("children: not one character of the alphabet per byte");
  return [...chars].map((c) => (zone === ROOT ? c : zone + c));
}
