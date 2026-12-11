/**
 * Collection descriptions (IXC1), as go-indexus-core internal/algebra reads
 * them: the mathematical object a collection is named by
 * (docs/protocol/collection-description.md). A client fetches the bytes with
 * GET /collection/<name> and checks that the name is their hash; the values
 * of zones combine as tree/algebra.js says.
 *
 * Golden vectors: testdata/description_vectors.json, written by the Go code.
 */

import { ROUTING_ALPHABET } from "../tree/alphabet.js";

const DOMAIN = "indexus.collection.v1\u0000";

/** Column kinds, by their code in a schema. */
export const KINDS = ["sum", "min", "max", "first", "last", "affine.a", "affine.b"];
const RUN_AFFINE = 5;
export const MAX_COLUMNS = 4096;

function fail(why) {
  throw new Error(`indexus: not a canonical collection description (${why})`);
}

/**
 * Decode IXC1 bytes. The bytes must be canonical: encoding the result gives
 * them back.
 * @param {Uint8Array} bytes
 */
export function decodeDescription(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const need = (n) => {
    if (at + n > bytes.length) fail("short");
    const from = at;
    at += n;
    return from;
  };
  const head = need(8);
  if (String.fromCharCode(...bytes.subarray(head, head + 4)) !== "IXC1" || bytes[head + 4] !== 1 || bytes[head + 7] !== 0) fail("header");
  const bitsPerChar = bytes[head + 5];
  const width = bytes[head + 6];
  const nonce = bytes.slice(need(16), at);
  const depths = need(2);
  const recordDepths = [bytes[depths], bytes[depths + 1]];
  const axisCount = bytes[need(1)];
  const axes = [];
  for (let a = 0; a < axisCount; a++) {
    const p = need(16);
    axes.push([view.getFloat64(p, true), view.getFloat64(p + 8, true)]);
  }
  let schedule = [];
  if (axisCount > 0 && bitsPerChar * width > 0) {
    const p = need(bitsPerChar * width);
    schedule = Array.from(bytes.subarray(p, p + bitsPerChar * width));
  }
  const runs = view.getUint16(need(2), true);
  const schema = [];
  for (let r = 0; r < runs; r++) {
    const p = need(3);
    const code = bytes[p];
    const count = view.getUint16(p + 1, true);
    if (count === 0 || code > RUN_AFFINE || schema.length + count > MAX_COLUMNS) fail("schema run");
    for (let c = 0; c < count; c++) {
      if (code === RUN_AFFINE) schema.push("affine.a", "affine.b");
      else schema.push(KINDS[code]);
    }
  }
  if (at !== bytes.length) fail("trailing bytes");
  const description = { bitsPerChar, width, nonce, recordDepths, axes, schedule, schema };
  const again = encodeDescription(description);
  if (again.length !== bytes.length || again.some((b, i) => b !== bytes[i])) fail("not canonical");
  return description;
}

/** The IXC1 bytes of a description (the inverse of decodeDescription). */
export function encodeDescription({ bitsPerChar, width, nonce, recordDepths, axes, schedule, schema }) {
  const out = [];
  const u16 = (n) => out.push(n & 0xff, (n >> 8) & 0xff);
  const f64 = (x) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, x, true);
    out.push(...b);
  };
  out.push(0x49, 0x58, 0x43, 0x31, 1, bitsPerChar, width, 0, ...nonce, recordDepths[0], recordDepths[1], axes.length);
  for (const [min, max] of axes) {
    f64(min);
    f64(max);
  }
  if (axes.length > 0) out.push(...schedule);
  const runs = [];
  for (let i = 0; i < schema.length; i++) {
    let code = KINDS.indexOf(schema[i]);
    if (schema[i] === "affine.a") {
      code = RUN_AFFINE;
      i++;
    }
    if (runs.length > 0 && runs[runs.length - 1][0] === code) runs[runs.length - 1][1]++;
    else runs.push([code, 1]);
  }
  u16(runs.length);
  for (const [code, count] of runs) {
    out.push(code);
    u16(count);
  }
  return Uint8Array.from(out);
}

/** The collection name of IXC1 bytes: the first 96 bits of their SHA-256. */
export async function descriptionName(bytes) {
  const domain = new TextEncoder().encode(DOMAIN);
  const input = new Uint8Array(domain.length + bytes.length);
  input.set(domain);
  input.set(bytes, domain.length);
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", input));
  let name = "";
  for (let i = 0; i < 16; i++) {
    const bit = i * 6;
    const v = (digest[bit >> 3] << 8) | digest[(bit >> 3) + 1];
    name += ROUTING_ALPHABET[(v >> (10 - (bit % 8))) & 63];
  }
  return name;
}

/**
 * Decode a description received for a collection and check that the name
 * is its hash: the client trusts no node for the algebra.
 */
export async function verifyDescription(name, bytes) {
  const description = decodeDescription(bytes);
  if ((await descriptionName(bytes)) !== name) {
    throw new Error(`indexus: the description does not match the collection name ${name}`);
  }
  return description;
}
