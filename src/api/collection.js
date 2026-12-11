// GET /collection/<name>: the collection's description (IXC1), verified
// against its name, or null for a collection without one.
import { peerUrl, requestPeer } from "./transport.js";
import { verifyDescription } from "../tree/description.js";

export async function readCollection(protocol, peer, name, options = {}) {
  try {
    const { data } = await requestPeer(
      peerUrl(protocol, peer.ip(), peer.port(), `/collection/${name}`, options.gateway),
      options,
    );
    return verifyDescription(name, new Uint8Array(data));
  } catch (error) {
    if (error?.response?.status === 404) return null;
    throw error;
  }
}
