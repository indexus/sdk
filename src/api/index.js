// One function per route of core/docs/protocol/http.md, named as the Go facade.
import { ping, neighbors } from "./peers.js";
import { readBlocks } from "./blocks.js";
import { readRecords, writeRecords } from "./records.js";
import { readChildren } from "./children.js";
import { readFingerprint } from "./fingerprint.js";
import { readContent } from "./content.js";
import { readCollection } from "./collection.js";

export class API {}
Object.assign(API.prototype, {
  ping,
  neighbors,
  readBlocks,
  readRecords,
  writeRecords,
  readChildren,
  readFingerprint,
  readContent,
  readCollection,
});
