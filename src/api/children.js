// GET /children: the child characters of a zone held on this peer, one byte each.
import { checkLocation, checkName, ROUTING_ALPHABET, ROOT } from "../tree/alphabet.js";
import { peerUrl, requestPeer } from "./transport.js";

/**
 * A hint from one peer, never a complete list: other peers can hold
 * children this one does not.
 * @returns {Promise<string[]>} the child locations held on this peer
 */
export async function readLocalChildren(protocol, peer, collection, zone, options = {}) {
  checkName(collection);
  checkLocation(zone);
  const { data } = await requestPeer(
    peerUrl(protocol, peer.ip(), peer.port(), "/children", options.gateway),
    options,
    { params: { collection, zone }, redirect: "error" },
  );
  const bytes = new Uint8Array(data);
  const chars = new Set(String.fromCharCode(...bytes));
  if (chars.size !== bytes.length || [...chars].some((c) => !ROUTING_ALPHABET.includes(c)))
    throw new Error("children: not one character of the alphabet per byte");
  return [...chars].map((c) => (zone === ROOT ? c : zone + c));
}
