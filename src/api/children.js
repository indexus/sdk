// GET /children: the child characters of a zone held on this peer, decoded by
// wire/children.js.
import { checkLocation, checkName } from "../tree/alphabet.js";
import { decodeChildren } from "../wire/children.js";
import { peerUrl, requestPeer } from "./transport.js";

/**
 * A hint from one peer, never a complete list: other peers can hold
 * children this one does not.
 * @returns {Promise<string[]>} the child locations held on this peer
 */
export async function readChildren(protocol, peer, collection, zone, options = {}) {
  checkName(collection);
  checkLocation(zone);
  const { data } = await requestPeer(
    peerUrl(protocol, peer.ip(), peer.port(), "/children", options.gateway),
    options,
    { params: { collection, zone }, redirect: "error" },
  );
  return decodeChildren(new Uint8Array(data), zone);
}
