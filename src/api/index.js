// One function per route of core/docs/protocol/http.md, named as the Go facade.
import { ping, neighbors } from "./peers.js";
import { readBlocks } from "./blocks.js";
import { readRecords, readLocalRecords, writeRecords } from "./records.js";
import { readLocalChildren } from "./children.js";
import { readLocalFingerprint } from "./fingerprint.js";
import { readContent } from "./content.js";
import { readCollection } from "./collection.js";

export class API {}
Object.assign(API.prototype, {
  ping,
  neighbors,
  readBlocks,
  readRecords,
  readLocalRecords,
  writeRecords,
  readLocalChildren,
  readLocalFingerprint,
  readContent,
  readCollection,
});
