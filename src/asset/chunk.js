// Checked bytes of a content asset: the SHA-256 is already verified. Not an
// IXB2 block, and nothing here touches the GPU.

const hash = /^[a-f0-9]{64}$/;

export function newChunk({ id, sha256, bytes }) {
  if (typeof id !== "string" || !id) throw Error("chunk id required");
  if (!hash.test(sha256 ?? "")) throw Error("chunk hash required");
  if (!(bytes instanceof Uint8Array)) throw Error("chunk bytes required");
  return { id, sha256, bytes, byteLength: bytes.byteLength };
}
