import { peerUrl, requestPeer } from "./transport.js";
import { RECORDS_CONTENT_TYPE, decodeRecords } from "../wire/records.js";

// Binary payloads are views on the IXRB response.
export async function getContentRecords(protocol, peer, collection, location, limit, options = {}) {
  const query = new URLSearchParams({
    collection,
    location,
    limit: String(limit),
    format: "binary",
  });
  const { data } = await requestPeer(
    `${peerUrl(protocol, peer.ip(), peer.port(), "/records", options.gateway)}?${query}`,
    options,
    { timeout: 30000, binaryContentType: RECORDS_CONTENT_TYPE },
  );
  return decodeRecords(data, limit).map((r) => ({ collection, ...r }));
}
