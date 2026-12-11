// Network tests describe a node's answer as Records and Zones. The network reads
// IXB2 only, so `withBlocks(api)` wraps a stub API whose readBlocks returns
// `{elements, redirects, unresolved, ingress}` and encodes that answer as IXB2: each
// element goes to the asked zone that is its longest prefix (the root holds
// the rest), rows grouped by key length. Elements read back carry the v1
// metric view (wire/block.js blocksToElements), as from a real node.
import { ROOT } from "../tree/alphabet.js";
import { decodeBlocks } from "../wire/block.js";
import { encodeBlocks } from "../store/testkit.mjs";
import { Observed } from "./observed.js";

function parentOf(hash, zones) {
  let best = null;
  for (const zone of zones) {
    if (zone === ROOT) continue;
    if (hash.length > zone.length && hash.startsWith(zone) && zone.length > (best?.length ?? -1))
      best = zone;
  }
  if (best !== null) return best;
  return zones.includes(ROOT) ? "" : null;
}

/** An `{elements, redirects, unresolved, ingress}` answer to `zones`, as the raw IXB2 answer. */
export function asBlocks(answer, zones) {
  const sections = new Map();
  for (const element of answer.elements ?? []) {
    const hash = element.hash();
    const parent = parentOf(hash, zones);
    if (parent === null) continue;
    const suffix = hash.slice(parent.length);
    const key = `${parent}/${suffix.length}`;
    let section = sections.get(key);
    if (!section) sections.set(key, (section = { parent, suffixes: [], count: [], values: [] }));
    section.suffixes.push(suffix);
    section.count.push(element.count());
    section.values.push(element.metrics?.() ?? []);
  }
  const blocks = [...sections.values()].map(({ parent, suffixes, count, values }) => {
    const m = Math.max(0, ...values.map((row) => row.length));
    const metrics = Array.from({ length: m }, (_, j) => values.map((row) => row[j] ?? 0));
    return { parent, suffixes, count, metrics };
  });
  const redirects = answer.redirects ?? [];
  const buffer = encodeBlocks(blocks, { redirects });
  const decoded = decodeBlocks(buffer);
  const rows = decoded.blocks.reduce((sum, block) => sum + block.n, 0);
  return {
    buffer,
    ...decoded,
    unresolved: answer.unresolved ?? [],
    ingress: answer.ingress ?? null,
    rows,
  };
}

/** Makes a stub API's element answers IXB2 answers. Returns the same object. */
export function withBlocks(api) {
  if (!api?.readBlocks || api.readBlocks.blocks) return api;
  const readBlocks = api.readBlocks.bind(api);
  api.readBlocks = async (protocol, peer, collection, locations, options) => {
    const answer = await readBlocks(protocol, peer, collection, locations, options);
    return answer?.blocks ? answer : asBlocks(answer, locations);
  };
  api.readBlocks.blocks = true;
  return api;
}

/**
 * The reads addressed to one explicit peer (observed.js), whose wire calls go
 * straight to `api`, with no peer table, scheduler or ping. A test stubs the
 * routes on `observed.link.api`.
 */
export function directObserved(api = {}) {
  return new Observed({
    link: {
      api,
      protocol: "http",
      gateway: null,
      options: (extra = {}) => extra,
      call: (_peer, _method, run) => run(),
      ready: async () => {},
    },
  });
}
