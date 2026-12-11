// /peers: who a node is, and whom it knows (IXN1).
import { Peer, contactPeer, decodePeers } from "../wire/peers.js";
import { peerUrl, requestPeer } from "./transport.js";

/**
 * POST /peers without a body: a client asks a bootstrap host who it is.
 * @returns {Promise<Peer>} the node, dialled at the address that answered
 */
export async function ping(protocol, ip, port, options = {}) {
  const { data } = await requestPeer(peerUrl(protocol, ip, port, "/peers", options.gateway), options, {
    method: "post",
  });
  const [self] = decodePeers(data).contacts;
  if (!self) throw new Error("peers: the node did not name itself");
  return new Peer(self.name, self.ips, self.port, ip);
}

/**
 * GET /peers?near=<id>: the neighbors a node knows nearest `near`.
 * @param {string} near an id in the routing alphabet
 * @returns {Promise<Peer[]>} the neighbors, without the node itself
 */
export async function neighbors(protocol, peer, near, options = {}) {
  const { data } = await requestPeer(
    peerUrl(protocol, peer.ip(), peer.port(), "/peers", options.gateway),
    options,
    { params: { near } },
  );
  return decodePeers(data)
    .contacts.slice(1)
    .map((contact) => contactPeer({ ...contact, ip: contact.ip || peer.ip() }));
}
