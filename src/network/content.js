// The bytes of an asset, streamed to a consumer.

/**
 * GET /content through the peer that holds `location`.
 * @param {{ path: string, compression?: string, consume: (response: Response) => Promise<any>, signal?: AbortSignal }} options
 */
export async function readContent(collection, location, options = {}) {
  if (typeof options.consume !== "function") throw new Error("Content read requires a stream consumer");
  await this.whenReady();
  const peer = this._zonePeer(collection, location);
  if (!peer) throw new Error("No peer for content read");
  return this._enqueueWire(
    peer,
    "readContent",
    () => this._api.readContent(this._protocol, peer, collection, this._wireOpts(options)),
    { collection, location },
    options.signal,
  );
}
