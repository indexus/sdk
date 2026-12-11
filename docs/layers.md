# SDK layers — contract

Status: contract. It mirrors the node's layers (`core/docs/protocol/`) so
that one word means one thing on both sides (glossary:
[core/docs/glossary.md](https://github.com/indexus/core/blob/main/docs/glossary.md)).
A layer imports only the layers above it in this list.

| # | Layer | Directory | Question it answers |
|---|-------|-----------|---------------------|
| 1 | tree    | `src/tree/`    | Where is it in the binary tree? |
| 2 | wire    | `src/wire/`    | Which bytes, in which format? (IXB2, IXRB, IXN1, IXC1, fingerprint, children, url64) |
| 3 | api     | `src/api/`     | Which route of a peer, and what does its answer mean? |
| 4 | store   | `src/store/`   | Which blocks do we hold, within which budget? |
| 5 | network | `src/network/` | Which peer do we ask, and what did this session already read? |
| 6 | asset   | `src/asset/`   | Which content asset, and is it the one described? |
| 7 | walk    | `src/walk/`    | In which order do we descend the tree for a view or a point? |
| 8 | query   | `src/query/`   | What do the records and blocks read answer? |
| 9 | gpu    | `src/gpu/`     | How do we compute and draw on the GPU? |
| 10 | edges  | `src/map/`, `src/react/`, `src/index.js` | Who uses it? (`src/map/heat/`: the heat pipeline, worker and main thread) |

`src/layers.test.mjs` checks the order on every `npm test`: a source file
imports its own layer and the layers before it, by relative paths, and
every directory of `src` is a layer. Tests and testkits may reach further.

The store comes before the network: the network's one zone cache is a
block store (`network/cache.js` over `createBlockStore`).

Rules:

- Inside the SDK, imports are relative. Never `from "js-indexus-sdk"`.
- No collection-specific business logic (DVF, weather) below `edges`.
- One concept, one name, one place: the SDK uses the node's words
  (`mode`, `zone`, `record`, `unresolved`) and keeps no alias of a former
  name. A rename changes its callers in the same change.

## 1. tree

The only home for the address algebra. Pure functions and small classes, no
I/O, no globals, no `Buffer` polyfill in new code (use `Uint8Array`).

```js
// src/tree/index.js — stable surface
export const ROOT;                 // "@"
export const ROUTING_ALPHABET;     // "0-9A-Za-z-_"  (node ids, zone keys, wire keys, Space cells)
export const BITS_PER_CHAR;        // 6
export function parent(location);           // "@" for depth 1, "" for root
export function isDirectChild(location, child);
export function zoneKey(collection, location);   // "collection/location", map keys only
export function zoneKeyID(collection, location); // Uint8Array, routing space
export function encodeFixed(bytes, length), decodeFixed(text);
export class Space;                // coordinates <-> location, bounds, xyz
export class Spherical, Linear;    // dimensions
export /* masks, offsets */;
export sumCount, sumMetrics, sumEqual, sumCountEqual, sumAdd, sumSubtract, sumOf; // wire.Sum algebra
export FINGERPRINT_ALGORITHM, mergeSubtreeFingerprints; // subtree content sums (fingerprint.js)
export isTyped, cellOrder, combineValues, foldInCellOrder, ...; // typed columns (algebra.js)
export class Record, Zone, Collection;
```

There is one alphabet, the routing alphabet of the glossary: `Space` writes the cell index of level `l` as
`ROUTING_ALPHABET[(cell + offset.at(l)) mod 64]`. A collection's offset is its
name read in that alphabet, repeated cyclically past the name's length, so it
is defined at every level up to `SETS_PRECISION` (32) and beyond. See
`core/docs/protocol/wire-block.md`, "Geometry".

## 2. wire

Every format, byte for byte with the node (`core/internal/wire`):
`wire/block.js` (IXB2), `wire/records.js` (IXRB version 4), `wire/peers.js`
(IXN1 and `Peer`), `wire/collection.js` (IXC1 collection descriptions),
`wire/fingerprint.js` (the 104 bytes of `/fingerprint`), `wire/children.js`
(one byte per child of `/children`), `wire/url64.js`. No I/O. `api/` holds
the routes only and decodes through these.

```js
/**
 * One rows section of an IXB2 response. Views share the response buffer:
 * no per-row object, no copy.
 * @typedef {object} RowsBlock
 * @property {string} parent        requested zone ("" for the root)
 * @property {number} suffixChars   characters of every key below parent
 * @property {number} keyWords      u32 words per key
 * @property {number} metricCount   m
 * @property {number} revision      0 = unknown
 * @property {number} n             rows
 * @property {4|8} metricBytes      4, or 8 when the read asked width f64
 * @property {Uint32Array} keys     n·keyWords, row-major
 * @property {Uint32Array} count    n
 * @property {Float32Array|Float64Array} metrics m·n, column-major (metric j at [j·n, j·n+n))
 */

/** @typedef {{location:string, name:string, ip:string, port:number}} Redirect */

// src/wire/block.js
export const BLOCK_CONTENT_TYPE = "application/vnd.indexus.block";
export function decodeBlocks(buffer)
  /* → {blocks: RowsBlock[], redirects: Redirect[], unresolved: string[], columns} */;
export function suffixAt(block, row)  /* → string; for tests and edges only */;
export function blocksToElements(collection, blocks) /* Zones and Records */;
```

A section kind the decoder does not know is an error. An `unresolved`
section (kind 5) names the zones the answering node could not resolve:
unknown, never empty. Zones and records built from blocks carry the metrics
the former element view carried (2 truncated, 3, 4; nothing at 0 and 1); the
blocks keep every column.

A binary record's payload is a `Uint8Array` (a view on the body), a JSON
payload arrives parsed. A delete is a record with `delete: true`.

## 3. api

One function per route of `core/docs/protocol/http.md`, through one fetch
path (`api/transport.js`: address, authorization, cancellation, deadline,
`ownerFromHeaders`, `transientFailure`). `API` gathers them for a caller
that stubs the routes.

```js
readBlocks(protocol, peer, collection, zones, { mode, width, columns, routingKey, gateway, signal })
  /* → {buffer, blocks, redirects, unresolved, columns, ingress, bytes, wireBytes, rows} */
readRecords(protocol, peer, collection, zone, { mode, limit, gateway, signal }) /* → records */
writeRecords(protocol, peer, collection, records, options) /* → {applied, owner} */
readChildren(...) /* → string[] */, readFingerprint(...) /* → fingerprint | null */
```

`mode` is the node's: `local`, `routed` (the default, never sent) or
`fresh`. `/blocks` is read as IXB2 only; an answer of another content type
is an error. A 409 and a relayed write name the owner
(`X-Indexus-Owner`, `X-Indexus-Owner-Name`); a write answer says how many
records it applied (`X-Indexus-Applied`), on an error as well.

## 4. store

One cache, keyed by handle, holding `RowsBlock`s as they arrived, with one
byte budget. Upper layers keep views, not copies.

`src/store` (public sub-path `./store`): `createBlockStore`, and the two ends
of the `BLOCKS` message, `sectionsOf` (worker) and `adoptBlocks` (main). API
in `docs/heat-pipeline.md` §(b), plus `drop(handles)` for the `DROP`
message and `entries()` to rebuild the GPU arena. A response buffer is
counted once and leaves as a whole.

## 5. network

A session with a mesh, `Network`, composed of modules that share no hidden
state:

| Module | Holds |
| --- | --- |
| `scheduler.js` | `Scheduler`: at most `concurrency` peer calls at once, each observed; `SharedRead` (one read, several callers) and `mapBounded` (one caller's fan-out) |
| `peers.js` | `Peers`: the routing table, the ingress, the owners learned, discovery |
| `cache.js` | `ZoneCache`: the one zone cache, a block store keyed by collection, zone and metrics |
| `batch.js` | `BlockBatch`: the readers of one tick merged into `/blocks` requests |
| `reads.js` | `Reads`: `readBlocks` and its view of one zone `readZone`, by mode |
| `records.js`, `inventory.js` | `Records`: `readRecords`, and the cached inventory of a zone (`cache: true`, `cachedRecords`) |
| `writes.js` | `Writes`: `writeRecords` grouped by owner, the rest retried after a partial write |
| `observed.js` | `Observed`: reads addressed to one peer, `readObservedCollection`, `refreshObservedCut`, `walkChildren` |
| `stats.js` | `ReadStats`: the counters of `stats()` |
| `gateway.js` | `GatewaySession`: a local session through an application gateway |

```js
const network = new Network({ hosts, mode: "routed", width: "f32", concurrency: 50,
  cacheBytes: 64 << 20, freshMaxAge: 5000, gateway, seeds, discovery: true });
network.readBlocks(collection, zones, { mode, width, columns, maxAge, signal, timeoutMs })
  /* → {answers: Answer[], empty: string[], unresolved: string[]} */
network.readZone(collection, zone, options)
  /* → (Zone|Record)[]: [] for an empty zone, null for an unresolved one */
network.readRecords(collection, zone, { mode, limit, cache, signal })
network.cachedRecords(collection, zone)
network.writeRecords(collection, records) /* → {applied}; a record with delete: true deletes */
network.discoverPeers() /* POST /peers to the bootstrap hosts, then GET /peers?near → peers added */
network.on("activity" | "peers" | "stats", handler) /* → stop(): every peer call, the table, the stats */
network.readChildren(collection, zone, { peer }), network.readFingerprint(collection, zone, { peer })
```

A session reads `routed` (through its ingress) or `local` (following the
owners itself, with `mode=local`); any read may ask `fresh`, which goes
past this session's cache unless its answer is younger than `freshMaxAge`
(`maxAge: 0` always goes). `readBlocks` and `readZone` read the same
cache: a zone is read once, whichever asked first. The reads of one tick
and one plan (route, width, columns) share their `/blocks` requests: the
session's are cut at `maxZones`, another plan's at the node's limit. An unresolved zone is
never cached and never counted as empty. A write forgets its zone and every
zone above it.

## 6. asset

Content assets (`asset/index.js`, `ContentAssets`): a collection
description's asset read in verified chunks (`asset/chunk.js`,
`asset/verify.js`) through `network.readContent`.

## 7. walk

The client owns each search's frontier, request budget and pagination state.
Schedule independent branches in bounded parallel reads and reuse observed
records and aggregates across filters, rankings and subsequent pages. Each
peer serves a bounded read of its own data. The client can compose observations
from different revisions under Indexus's eventual convergence contract.

One descent of the tree with two policies: by viewport overlap and depth
(`walkViewport`, `src/walk/index.js`, with `createZoneIndex` for per-zone
summaries and `planMotion` for the subdivision fades) and by distance
(`Nearby`, `src/walk/nearby/`). A zone `readZone` leaves unresolved is
unknown: the walk does not ingest it as empty.

## 8. query

Algorithms over the records and blocks a caller read: facets, histograms,
BM25, exact and IVF vector search, presence masks, `selectRecords`. No I/O.
Their entry point is `js-indexus-sdk/query` (`src/query/index.js`), not the
root.

## 9. gpu

```js
// src/gpu/cells.js
/**
 * Tables a kernel needs to turn wire keys into Space bounds. A wire key digit
 * r at level l is the Space cell (r - offset[l]) mod 64: one alphabet.
 * @returns {{
 *   coordinates: number,            // C, coordinates of the Space
 *   maxLevels: number,
 *   mask: Uint32Array,              // maxLevels·6: coordinate refined by bit n of level l
 *   offset: Uint32Array,            // maxLevels: Space offset of level l, in 0..63
 * }}
 */
export function spaceTables(space, maxLevels = 32);

/**
 * Bounds of a block's parent zone, computed on the CPU in float64 once per
 * block. The kernel only decodes the suffix, so float32 keeps its precision
 * at any depth.
 * @returns {Float64Array} 2·C (min, max per coordinate)
 */
export function parentBounds(space, parentLocation);
```

The first cells kernel (`projectRowsCPU`, `projectRowsGPU`: rows → bounds →
viewport culling) has no production caller since the pack kernel draws. It
lives in `src/gpu/project.testkit.mjs` as the real-GPU check of the shared
suffix decode (`scripts/gpu-check/cells-check`) and a perf reference.

Rules: one device per realm (`gpu/device.js`); no read-back between two GPU
stages; `mapAsync` only for what the CPU must actually read.

The other modules of `./gpu`: `arena.js` (a collection's blocks on the GPU),
`pack.js` (blocks → instances), `frame.js` (one submit per device and turn),
`field.js` and `combine.js` (see [compose.md](compose.md)), `raster.js` (a
field as a texture), `draw.js` (the heat of instances: mask, accumulation,
normalize; WGSL in `wgsl/draw.js`, mask geometry in `mask.js`), `copy.js`.
`map/visualization/AverageGridLayerWebGPU.js` puts `draw.js` on a MapLibre
map.

## 10. edges

`src/map/heat/` is the whole heat pipeline: the worker (`worker.js`, the
export `js-indexus-sdk/map/heat-worker`; it reads, keeps one summary per
zone, plans, reconciles, overlays points, searches with `Nearby`, and loads
the polygon covering `polygonCovering.wasm`), its options (`options.js`,
`config.js`) and the main-thread side (`pipeline.js`, `compose.js`).
`src/map/` adds the MapLibre layer and styles; `src/react/` the hook.

## Shared fixtures

`src/wire/testdata/` holds copies of `core/internal/wire/testdata/`.
Changing one side without the other fails both test suites.
