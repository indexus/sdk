// IXN1: peers, the body of /peers (core/docs/protocol/http.md, "IXN1 peers").
// Little endian:
//
//   "IXN1" | u8 version 1 | u8 flags | u16 0 | u32 count | count × contact
//   flags: bit 0 = this node serves clients (client ready)
//   contact: u8 len, name | u8 len, scheme | u16 port |
//            u8 len, ip | u8 n, n × (u8 len, ip) |
//            u16 len, cert (the node certificate as signed JSON; 0 = none)

import { decodeFixed } from "../tree/alphabet.js";

const VERSION = 1;
const HEADER_BYTES = 12;
const MAGIC = [0x49, 0x58, 0x4e, 0x31]; // IXN1
const CLIENT_READY = 1;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

/** A node, as a contact. Its name is its ID in the routing alphabet. */
export class Peer {
  /**
   * @param {string} name
   * @param {string[]} ips every address the node is known by
   * @param {number} port
   * @param {string} ip the address to dial
   */
  constructor(name, ips, port, ip) {
    this._id = decodeFixed(name);
    this._hash = name;
    this._ips = ips;
    this._port = port;
    this._ip = ip;
  }

  id() {
    return this._id;
  }
  hash() {
    return this._hash;
  }
  ips() {
    return this._ips;
  }
  port() {
    return this._port;
  }
  ip() {
    return this._ip;
  }
}

/**
 * @typedef {{ name: string, scheme: string, port: number, ip: string, ips: string[], cert: string }} Contact
 *   `cert`: the signed JSON of the node certificate, "" for none
 */

/** The Peer of a contact: dial its `ip`. */
export function contactPeer(contact) {
  return new Peer(contact.name, contact.ips, contact.port, contact.ip);
}

/**
 * @param {ArrayBuffer | Uint8Array} body
 * @returns {{ clientReady: boolean, contacts: Contact[] }}
 */
export function decodePeers(body) {
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < HEADER_BYTES || MAGIC.some((b, i) => bytes[i] !== b)) {
    throw new Error("peers: not IXN1");
  }
  if (bytes[4] !== VERSION || view.getUint16(6, true) !== 0) {
    throw new Error(`peers: IXN1 version ${bytes[4]}, this client reads ${VERSION}`);
  }
  let at = HEADER_BYTES;
  const take = (n) => {
    if (n > bytes.length - at) throw new Error("peers: truncated IXN1");
    at += n;
    return at - n;
  };
  const text = (n) => utf8.decode(bytes.subarray(take(n), at));
  const count = view.getUint32(8, true);
  const contacts = [];
  for (let i = 0; i < count; i++) {
    const name = text(bytes[take(1)]);
    const scheme = text(bytes[take(1)]);
    const port = view.getUint16(take(2), true);
    const ip = text(bytes[take(1)]);
    const ips = Array.from({ length: bytes[take(1)] }, () => text(bytes[take(1)]));
    const cert = text(view.getUint16(take(2), true));
    contacts.push({ name, scheme, port, ip, ips, cert });
  }
  if (at !== bytes.length) throw new Error("peers: bytes after the last IXN1 contact");
  return { clientReady: (bytes[5] & CLIENT_READY) !== 0, contacts };
}

/**
 * @param {{ clientReady?: boolean, contacts: Contact[] }} peers
 * @returns {Uint8Array}
 */
export function encodePeers({ clientReady = false, contacts }) {
  const chunks = [];
  const short = (value, name) => {
    const b = encoder.encode(String(value ?? ""));
    if (b.length > 0xff) throw new RangeError(`peers: ${name} longer than 255 bytes`);
    chunks.push(Uint8Array.of(b.length), b);
  };
  for (const contact of contacts) {
    short(contact.name, "name");
    short(contact.scheme, "scheme");
    chunks.push(u16(contact.port));
    short(contact.ip, "ip");
    const ips = contact.ips ?? [];
    if (ips.length > 0xff) throw new RangeError("peers: more than 255 addresses");
    chunks.push(Uint8Array.of(ips.length));
    for (const ip of ips) short(ip, "ip");
    const cert = encoder.encode(contact.cert ?? "");
    if (cert.length > 0xffff) throw new RangeError("peers: certificate longer than 65535 bytes");
    chunks.push(u16(cert.length), cert);
  }
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, HEADER_BYTES));
  bytes.set(MAGIC);
  bytes[4] = VERSION;
  bytes[5] = clientReady ? CLIENT_READY : 0;
  new DataView(bytes.buffer).setUint32(8, contacts.length, true);
  let at = HEADER_BYTES;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

function u16(value) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, value, true);
  return b;
}
