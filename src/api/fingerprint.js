// GET /fingerprint: the fingerprint of a zone's subtree on this peer
// (core/docs/protocol/subtree-fingerprint.md), decoded by wire/fingerprint.js.
import { checkLocation, checkName } from "../tree/alphabet.js";
import { FINGERPRINT_ALGORITHM } from "../tree/fingerprint.js";
import { decodeFingerprint } from "../wire/fingerprint.js";
import { peerUrl, requestPeer } from "./transport.js";

/**
 * @returns {Promise<ReturnType<typeof decodeFingerprint> | null>} null when
 *   the peer has no observation (204)
 */
export async function readFingerprint(protocol, peer, collection, zone, options = {}) {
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
  return decodeFingerprint(new Uint8Array(data));
}
