// GET /content: the bytes of an asset, streamed to a consumer. Fetch decodes
// HTTP gzip as it reads; the consumer runs inside Network's wire slot.
import { peerUrl, requestPeer } from "./transport.js";

/** @param {{ path: string, compression?: string, consume: (response: Response) => Promise<any> }} options */
export async function readContent(protocol, peer, collection, options) {
  const { data } = await requestPeer(
    peerUrl(protocol, peer.ip(), peer.port(), "/content", options.gateway),
    options,
    {
      params: { collection, path: options.path, encoding: options.compression ?? "auto" },
      consume: options.consume,
    },
  );
  return data;
}
