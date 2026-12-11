import { peerUrl, requestPeer } from "./transport.js";

const BLOB_FRAME = "application/x-indexus-ixf1";

function blobWrite(metadata, payload, size) {
  if (size > 0xffffffff) throw new RangeError("IXF1 payload exceeds the frame length field");
  const header = new TextEncoder().encode(JSON.stringify(metadata));
  const prefix = new Uint8Array(8);
  prefix.set([0x49, 0x58, 0x46, 0x31]); // IXF1
  new DataView(prefix.buffer).setUint32(4, header.length, true);
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, size, true);
  return new Blob([prefix, header, length, payload], { type: BLOB_FRAME });
}

/** Write the canonical record identity and metrics; payload remains optional. */
export async function addItem(
  protocol,
  peer,
  collection,
  root,
  location,
  metrics,
  reference,
  options = {},
) {
  const { payload } = options;
  const item = { collection, location, metrics, id: reference };
  const entry = { item, root, current: location };
  let request;
  const isBlob = typeof Blob !== "undefined" && payload instanceof Blob;
  if (isBlob || payload instanceof Uint8Array) {
    item.binary = true;
    request = {
      body: blobWrite(entry, payload, isBlob ? payload.size : payload.byteLength),
      headers: { "Content-Type": BLOB_FRAME },
    };
  } else {
    item.payload = payload;
    request = { data: entry };
  }
  await requestPeer(peerUrl(protocol, peer.ip(), peer.port(), "/item", options.gateway), options, {
    method: "post",
    ...request,
  });
}
