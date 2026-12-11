// IXRB: records, read and written (core/docs/protocol/wire-block.md, "Records
// (IXRB)"). One version, the same bytes for a /records answer and a POST
// /records body. Little endian:
//
//   "IXRB" | u8 version 4 | 3 × u8 0 | u32 count | count × record
//   record: u16 n, location | u16 n, id | u8 n, request id | u8 flags |
//           u16 m | f64 weight | m × f64 metrics | u32 n | 0 to 3 × u8 0 | payload
//   flags:  bit 0  the payload is raw bytes (a binary record); else JSON text
//           bit 1  delete: remove the record (location, id); the rest is ignored
//
// Every payload starts at a body offset that is a multiple of 4, so a binary
// payload decodes as a view on the body that reads as 32-bit words in place.

/**
 * One record, as decoded and as written. The collection is the request's.
 * @typedef {{
 *   location: string,
 *   id: string,
 *   requestId?: string,
 *   delete?: boolean,
 *   weight?: number,
 *   metrics?: ArrayLike<number>,
 *   payload?: unknown,
 * }} RecordFields
 *   `payload`: a Uint8Array is a binary record; any other value is written as
 *   JSON text; undefined is no payload.
 */

export const RECORDS_CONTENT_TYPE = "application/vnd.indexus.records";

const VERSION = 4;
const HEADER_BYTES = 12;
const MAGIC = [0x49, 0x58, 0x52, 0x42]; // IXRB
const MIN_RECORD_BYTES = 2 + 2 + 1 + 1 + 2 + 8 + 4;
const BINARY = 1;
const DELETE = 2;
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();

const pad4 = (at) => (4 - (at % 4)) % 4;

/**
 * @param {ArrayBuffer | Uint8Array} body
 * @param {number} [limit] the most records accepted
 * @returns {Array<RecordFields & { requestId: string, delete: boolean, weight: number, metrics: number[] }>}
 *   a binary payload is a view on `body`; a JSON payload is parsed; a record
 *   without payload has none.
 */
export function decodeRecords(body, limit = Infinity) {
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < HEADER_BYTES || MAGIC.some((b, i) => bytes[i] !== b)) {
    throw new Error("records: not IXRB");
  }
  if (bytes[4] !== VERSION || bytes[5] | bytes[6] | bytes[7]) {
    throw new Error(`records: IXRB version ${bytes[4]}, this client reads ${VERSION}`);
  }
  const count = view.getUint32(8, true);
  if (count > limit) throw new Error(`records: ${count} records, more than the ${limit} asked`);
  if (count > (bytes.length - HEADER_BYTES) / MIN_RECORD_BYTES)
    throw new Error("records: truncated IXRB");
  let at = HEADER_BYTES;
  const take = (n) => {
    if (n > bytes.length - at) throw new Error("records: truncated IXRB");
    at += n;
    return at - n;
  };
  // A plain Uint8Array view, also when the body is a Node Buffer.
  const slice = (n) => new Uint8Array(bytes.buffer, bytes.byteOffset + take(n), n);
  const text = (n) => utf8.decode(slice(n));
  const records = new Array(count);
  for (let i = 0; i < count; i++) {
    const location = text(view.getUint16(take(2), true));
    const id = text(view.getUint16(take(2), true));
    const requestId = text(bytes[take(1)]);
    const flags = bytes[take(1)];
    const metricCount = view.getUint16(take(2), true);
    const weight = view.getFloat64(take(8), true);
    const metricsAt = take(8 * metricCount);
    const metrics = new Array(metricCount);
    for (let j = 0; j < metricCount; j++) metrics[j] = view.getFloat64(metricsAt + 8 * j, true);
    const n = view.getUint32(take(4), true);
    const padAt = take(pad4(at));
    for (let p = padAt; p < at; p++) {
      if (bytes[p] !== 0) throw new Error("records: IXRB padding is not zero");
    }
    const raw = slice(n);
    const record = { location, id, requestId, delete: (flags & DELETE) !== 0, weight, metrics };
    if (flags & BINARY) record.payload = raw;
    else if (n > 0) record.payload = JSON.parse(utf8.decode(raw));
    records[i] = record;
  }
  if (at !== bytes.length) throw new Error("records: bytes after the last IXRB record");
  return records;
}

/**
 * @param {RecordFields[]} records
 * @returns {Uint8Array} the IXRB body, alone in its buffer
 */
export function encodeRecords(records) {
  const parts = records.map((record) => {
    const remove = record.delete === true;
    const payload = remove ? undefined : record.payload;
    const binary = payload instanceof Uint8Array;
    const metrics = remove ? [] : Array.from(record.metrics ?? [], Number);
    if (metrics.length > 0xffff) throw new RangeError("records: more than 65535 metrics");
    return {
      location: field(record.location, 0xffff, "location"),
      id: field(record.id, 0xffff, "id"),
      requestId: field(record.requestId ?? "", 0xff, "request id"),
      flags: (binary ? BINARY : 0) | (remove ? DELETE : 0),
      weight: remove ? 0 : Number(record.weight ?? 0),
      metrics,
      payload: binary
        ? payload
        : payload === undefined
          ? new Uint8Array()
          : encoder.encode(JSON.stringify(payload)),
    };
  });
  let size = HEADER_BYTES;
  for (const part of parts) {
    if (part.payload.length > 0xffffffff) throw new RangeError("records: payload too large");
    size += 2 + part.location.length + 2 + part.id.length + 1 + part.requestId.length;
    size += 1 + 2 + 8 + 8 * part.metrics.length + 4;
    size += pad4(size) + part.payload.length;
  }
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  bytes.set(MAGIC);
  bytes[4] = VERSION;
  view.setUint32(8, parts.length, true);
  let at = HEADER_BYTES;
  const put = (b) => {
    bytes.set(b, at);
    at += b.length;
  };
  for (const part of parts) {
    view.setUint16(at, part.location.length, true);
    at += 2;
    put(part.location);
    view.setUint16(at, part.id.length, true);
    at += 2;
    put(part.id);
    bytes[at++] = part.requestId.length;
    put(part.requestId);
    bytes[at++] = part.flags;
    view.setUint16(at, part.metrics.length, true);
    view.setFloat64(at + 2, part.weight, true);
    at += 10;
    for (const value of part.metrics) {
      view.setFloat64(at, value, true);
      at += 8;
    }
    view.setUint32(at, part.payload.length, true);
    at += 4 + pad4(at + 4);
    put(part.payload);
  }
  return bytes;
}

function field(value, max, name) {
  const bytes = encoder.encode(String(value));
  if (bytes.length > max) throw new RangeError(`records: ${name} longer than ${max} bytes`);
  return bytes;
}
