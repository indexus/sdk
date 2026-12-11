// GET /children: the child characters of a zone held on this peer, one byte each.
import { checkLocation, checkName, LOCATION_ALPHABET, ROOT } from "../tree/alphabet.js";
import { peerUrl, requestPeer } from "./transport.js";

/**
 * @returns {Promise<{ children: string[], complete: boolean }>} child
 *   locations; `complete` from `X-Indexus-Children-Complete`
 */
export async function readLocalChildren(protocol, peer, collection, zone, options = {}) {
  checkName(collection);
  checkLocation(zone);
  const { headers, data } = await requestPeer(
    peerUrl(protocol, peer.ip(), peer.port(), "/children", options.gateway),
    options,
    { params: { collection, zone }, redirect: "error" },
  );
  const bytes = new Uint8Array(data);
  const chars = new Set(String.fromCharCode(...bytes));
  if (chars.size !== bytes.length || [...chars].some((c) => !LOCATION_ALPHABET.includes(c)))
    throw new Error("children: not one character of the alphabet per byte");
  const complete = headers["x-indexus-children-complete"];
  if (complete !== "0" && complete !== "1") throw new Error("children: no X-Indexus-Children-Complete");
  return { children: [...chars].map((c) => (zone === ROOT ? c : zone + c)), complete: complete === "1" };
}
