import assert from "node:assert/strict";
import test from "node:test";
import { directObserved } from "./stub.testkit.mjs";

test("a failed record read cannot turn into a successful empty selection", async () => {
  const net = directObserved({}), peers = ["old", "owner"];
  net.link.api.readLocalChildren = async () => [];
  for (const status of [409, 413, 503]) {
    const error = Object.assign(new Error("read failed"), { response: { status } });
    const tried = [];
    net.link.api.readRecords = async (_, peer) => { tried.push(peer); throw error; };
    await assert.rejects(net.readObservedCollection("Demo000000000000", { peers, maxRequests: 4 }), e => e === error);
    assert.deepEqual(tried, status === 409 ? peers : ["old"]);
  }
});

test("both discovery and record reads count toward the client budget", async () => {
  const net = directObserved({});
  net.link.api.readLocalChildren = async (_, peer, name, location) => (location === "@" ? ["a"] : []);
  let reads = 0;
  net.link.api.readRecords = async () => { reads++; return []; };
  for (const budget of [1, 2, 3]) {
    reads = 0;
    await assert.rejects(net.readObservedCollection("Demo000000000000", { peers: ["p"], maxRequests: budget }), /budget/);
    assert.equal(reads, Math.max(0, budget - 2));
  }
  assert.deepEqual(await net.readObservedCollection("Demo000000000000", { peers: ["p"], maxRequests: 4 }),
    { records: [], requests: 4 });
});

test("a shared root is read successfully once after an explicit ownership refusal", async () => {
  const net = directObserved({}), peers = ["previous", "current"], tried = [];
  net.link.api.readLocalChildren = async () => [];
  const row = { id: "root", location: "@" };
  net.link.api.readRecords = async (_, peer) => {
    tried.push(peer);
    if (peer === "previous") throw Object.assign(new Error("ownership changed"), {response:{status:409}});
    return [row];
  };
  const result = await net.readObservedCollection("Demo000000000000", { peers, maxRequests: 4 });
  assert.deepEqual(tried, peers);
  assert.deepEqual(result, { records: [row], requests: 4 });
});

const nextTurn = () => new Promise(resolve => setTimeout(resolve, 0));

test("concurrent reads preserve serial address order, including interior nodes", async () => {
  for (const width of [1, 2, undefined]) {
    const net = directObserved({});
    let active = 0, peak = 0;
    net.link.api.readLocalChildren = async (_, peer, collection, location) =>
      (location === "@" ? ["a","b","c","d"] : []);
    net.link.api.readRecords = async (_, peer, collection, location) => {
      peak = Math.max(peak, ++active);
      await nextTurn();
      if (location === "@") await nextTurn();
      active--;
      return [{location}];
    };
    const pass = await net.readObservedCollection("Demo000000000000", { peers: ["p"], maxRequests:10, concurrency:width});
    assert.deepEqual(pass.records.map(row => row.location), ["@", "a", "b", "c", "d"]);
    assert.equal(peak, width ?? 4);
    assert.equal(pass.requests, 10);
  }
});

test("a fatal read drains its sibling and prevents another ownership retry", async () => {
  const net = directObserved({}), reads = [];
  net.link.api.readLocalChildren = async (_, peer, collection, location) =>
    (location === "@" ? ["a","b"] : []);
  const unavailable = Object.assign(new Error("unavailable"), {response:{status:503}});
  let drained = false;
  net.link.api.readRecords = async (_, peer, collection, location) => {
    reads.push([peer,location]);
    if (location === "@") throw unavailable;
    await nextTurn();
    drained = true;
    throw Object.assign(new Error("not owner"), {response:{status:409}});
  };
  await assert.rejects(net.readObservedCollection("Demo000000000000", { peers: ["p","q"], maxRequests:20, concurrency:2 }), e=>e===unavailable);
  assert.equal(drained,true);
  assert.deepEqual(reads,[["p","@"],["p","a"]]);
});

test("canceling during a read suppresses queued calls and the partial result", async () => {
  const net = directObserved({}), abort = new AbortController(), calls = [];
  net.link.api.readLocalChildren = async (_, peer, collection, location) =>
    (location === "@" ? ["a","b","c"] : []);
  net.link.api.readRecords = async (_, peer, collection, location) => {
    calls.push(location);
    await nextTurn();
    abort.abort();
    return [];
  };
  await assert.rejects(net.readObservedCollection("Demo000000000000", { peers: ["p"], maxRequests:20, concurrency:2, signal:abort.signal}), e=>e.code==="ERR_CANCELED");
  assert.deepEqual(calls, ["@", "a"]);
});
