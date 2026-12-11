// WGSL of the pack kernel (gpu/pack.js): reduceParents, writeOutputs,
// shiftPrevious and markLeave over the walk plan and the arena's blocks.
import { suffixWGSL } from "./suffix.js";
import { FIELD_ROW_WORDS } from "../field.js";
import {
  FLAG_ENTER,
  FLAG_LEAVE,
  FLAG_NUDGE,
  FLAG_VIRTUAL,
  FLOATS_PER_INSTANCE as INSTANCE_FLOATS,
} from "../../walk/pack.js";

export const POSITION_METRICS = 1;
export const TABLE_WORDS = 12;
export const ANCHOR_WORDS = 4;
export const MAX_GROUPS = 65535;
// Metric centroids: sums whose mean is above this are integers, scaled by
// metricScale (the v1 rule).
export const SCALED_DETECTION_THRESHOLD = 10000;

export const packShader = /* wgsl */ `
struct Rule {
  num: i32,
  den: i32,
  minDen: f32,
  transform: u32,
}

struct Params {
  rules: array<Rule, 3>,
  view: vec4f,
  ruleCount: u32,
  positionMode: u32,
  latIndex: i32,
  lngIndex: i32,
  metricScale: f32,
  latOffset: f32,
  lngOffset: f32,
  maxLevels: u32,
  step: u32,
  size: u32,
  capacity: u32,
  entriesAt: u32,
  outputsAt: u32,
  parentsAt: u32,
  anchorsAt: u32,
  leaveAt: u32,
  leaveSlotStartAt: u32,
  leaveEntryCount: u32,
  leaveSlotCount: u32,
  transition: u32,
  previousDepth: f32,
  currentDepth: f32,
  previousCount: u32,
  fieldRows: u32,
  zoneCellsAt: u32,
  // Heat shift of each rule (scalars: a uniform array would need a 16-byte stride).
  shift0: f32,
  shift1: f32,
  shift2: f32,
}

struct Entry {
  blockHandle: u32,
  firstRow: u32,
  rowCount: u32,
  slot: i32,
  resolution: u32,
  flags: u32,
  outBase: u32,
  binCapacity: u32,
}

struct Block {
  keysOff: u32,
  countOff: u32,
  metricsOff: u32,
  n: u32,
  keyWords: u32,
  suffixChars: u32,
  metricCount: u32,
  depth: u32,
  origin: vec4f,
}

// Two runs of rows of one block: [a.x, a.y) then [b.x, b.y).
struct Runs {
  a: vec2u,
  b: vec2u,
}

// One output: its first entry and block, the geometric bits of its cell
// below the block's parent and, for a virtual bin, its bin and its rows.
struct Cell {
  entryCount: u32,
  firstEntry: u32,
  entry: Entry,
  blk: Block,
  bits: u32,
  isVirtual: bool,
  bin: u32,
  runs: Runs,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> plan: array<u32>;
@group(0) @binding(2) var<storage, read> blockTable: array<u32>;
@group(0) @binding(3) var<storage, read> keys: array<u32>;
@group(0) @binding(4) var<storage, read> counts: array<u32>;
@group(0) @binding(5) var<storage, read> metrics: array<f32>;
@group(0) @binding(6) var<storage, read_write> work: array<u32>;
@group(0) @binding(7) var<storage, read_write> instances: array<f32>;
@group(0) @binding(8) var<storage, read> previous: array<f32>;
@group(0) @binding(9) var<storage, read_write> field: array<u32>;

var<workgroup> laneCount: array<u32, 64>;
var<workgroup> laneSums: array<array<f32, 8>, 64>;

${suffixWGSL({ keys: "keys", tables: "plan" })}

fn entryAt(at: u32, e: u32) -> Entry {
  let b = at + e * 8u;
  return Entry(plan[b], plan[b + 1u], plan[b + 2u], bitcast<i32>(plan[b + 3u]), plan[b + 4u], plan[b + 5u],
               plan[b + 6u], plan[b + 7u]);
}

fn blockAt(h: u32) -> Block {
  let b = h * ${TABLE_WORDS}u;
  let origin = vec4f(bitcast<f32>(blockTable[b + 8u]), bitcast<f32>(blockTable[b + 9u]),
                     bitcast<f32>(blockTable[b + 10u]), bitcast<f32>(blockTable[b + 11u]));
  return Block(blockTable[b], blockTable[b + 1u], blockTable[b + 2u], blockTable[b + 3u], blockTable[b + 4u],
               blockTable[b + 5u], blockTable[b + 6u], blockTable[b + 7u], origin);
}

fn keyOf(blk: Block, row: u32) -> u32 {
  return blk.keysOff + row * blk.keyWords;
}

// First row of [start, stop) whose characters 1..k are not below want, in
// routing order. A wanted digit of 64 is above every character.
fn lowerBound(blk: Block, start: u32, stop: u32, want: array<u32, 6>, k: u32) -> u32 {
  var digits = want;
  var lo = start;
  var hi = stop;
  while (lo < hi) {
    let mid = (lo + hi) >> 1u;
    let key = keyOf(blk, mid);
    var under = false;
    for (var i = 0u; i < k; i++) {
      let digit = suffixDigit(key, i + 1u);
      if (digit != digits[i]) {
        under = digit < digits[i];
        break;
      }
    }
    if (under) {
      lo = mid + 1u;
    } else {
      hi = mid;
    }
  }
  return lo;
}

// Rows of a virtual entry whose geometric bits [6, bits) are bin. The entry
// holds one first character; below it, the full characters of the bin are
// exact routing digits and its last bits are a range of geometric digits,
// which the level's offset rotates into one or two ranges of routing digits.
fn binRuns(entry: Entry, blk: Block, bits: u32, bin: u32) -> Runs {
  var runs: Runs;
  let start = entry.firstRow;
  let stop = start + entry.rowCount;
  if (bits <= 6u) {
    runs.a = vec2u(start, stop);
    return runs;
  }
  let below = bits - 6u;
  let k = (below + 5u) / 6u;
  let take = below - (k - 1u) * 6u;
  let offsetBase = params.maxLevels * 6u + blk.depth + 1u;
  var want = array<u32, 6>(0u, 0u, 0u, 0u, 0u, 0u);
  for (var i = 0u; i + 1u < k; i++) {
    let exact = (bin >> (below - (i + 1u) * 6u)) & 63u;
    want[i] = (exact + plan[offsetBase + i]) & 63u;
  }
  let width = 1u << (6u - take);
  let low = (bin & ((1u << take) - 1u)) << (6u - take);
  let digit = (low + plan[offsetBase + k - 1u]) & 63u;
  want[k - 1u] = digit;
  let a0 = lowerBound(blk, start, stop, want, k);
  if (digit + width <= 64u) {
    want[k - 1u] = digit + width;
    runs.a = vec2u(a0, lowerBound(blk, a0, stop, want, k));
    return runs;
  }
  want[k - 1u] = 64u;
  runs.a = vec2u(a0, lowerBound(blk, a0, stop, want, k));
  want[k - 1u] = 0u;
  let b0 = lowerBound(blk, start, a0, want, k);
  want[k - 1u] = digit + width - 64u;
  runs.b = vec2u(b0, lowerBound(blk, b0, a0, want, k));
  return runs;
}

fn cellAt(index: u32) -> Cell {
  var cell: Cell;
  cell.firstEntry = plan[params.outputsAt + 2u * index];
  cell.entryCount = plan[params.outputsAt + 2u * index + 1u];
  if (cell.entryCount == 0u) {
    return cell;
  }
  cell.entry = entryAt(params.entriesAt, cell.firstEntry);
  cell.blk = blockAt(cell.entry.blockHandle);
  cell.bits = (cell.entry.resolution - cell.blk.depth * params.step) * params.size;
  cell.isVirtual = (cell.entry.flags & ${FLAG_VIRTUAL}u) != 0u;
  if (cell.isVirtual) {
    cell.bin = index - cell.entry.outBase;
    cell.runs = binRuns(cell.entry, cell.blk, cell.bits, cell.bin);
  }
  return cell;
}

fn outputIndex(group: vec3u) -> u32 {
  return group.y * ${MAX_GROUPS}u + group.x;
}

// Columns 0..5: numerator and denominator of each rule; 6, 7: lat, lng.
fn column(k: u32) -> i32 {
  if (k == 6u) {
    return params.latIndex;
  }
  if (k == 7u) {
    return params.lngIndex;
  }
  let rule = params.rules[k >> 1u];
  if ((k & 1u) == 0u) {
    return rule.num;
  }
  return rule.den;
}

fn metricAt(blk: Block, col: i32, row: u32) -> f32 {
  if (col < 0 || u32(col) >= blk.metricCount) {
    return 0.0;
  }
  return metrics[blk.metricsOff + u32(col) * blk.n + row];
}

// One lane's share of a run: rows span.x + lane, then every 64th; columns
// [head, head + width).
fn addRows(blk: Block, span: vec2u, lane: u32, head: u32, width: u32, count: ptr<function, u32>,
           acc: ptr<function, array<f32, 8>>) {
  for (var r = span.x + lane; r < span.y; r += 64u) {
    *count += counts[blk.countOff + r];
    for (var k = head; k < head + width; k++) {
      (*acc)[k] += metricAt(blk, column(k), r);
    }
  }
}

fn treeReduce(lane: u32) {
  for (var s = 32u; s > 0u; s >>= 1u) {
    if (lane < s) {
      laneCount[lane] += laneCount[lane + s];
      for (var k = 0u; k < 8u; k++) {
        laneSums[lane][k] += laneSums[lane + s][k];
      }
    }
    workgroupBarrier();
  }
}

fn hasMetricPosition(blk: Block) -> bool {
  return params.positionMode == ${POSITION_METRICS}u && u32(params.latIndex) < blk.metricCount &&
         u32(params.lngIndex) < blk.metricCount;
}

// Sums of the enclosing bin of each group of sibling virtual bins, written
// by the first sibling's workgroup at work[3·index].
@compute @workgroup_size(64)
fn reduceParents(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) lid: vec3u) {
  let index = outputIndex(group);
  if (index >= params.capacity) {
    return;
  }
  let cell = cellAt(index);
  let siblings = (1u << params.size) - 1u;
  let lead = cell.entryCount > 0u && cell.isVirtual && (cell.bin & siblings) == 0u && hasMetricPosition(cell.blk);
  var count = 0u;
  var acc = array<f32, 8>(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
  if (lead) {
    let runs = binRuns(cell.entry, cell.blk, cell.bits - params.size, cell.bin >> params.size);
    addRows(cell.blk, runs.a, lid.x, 6u, 2u, &count, &acc);
    addRows(cell.blk, runs.b, lid.x, 6u, 2u, &count, &acc);
  }
  laneCount[lid.x] = count;
  laneSums[lid.x] = acc;
  workgroupBarrier();
  treeReduce(lid.x);
  if (lid.x == 0u && lead) {
    work[index * 3u] = laneCount[0];
    work[index * 3u + 1u] = bitcast<u32>(laneSums[0][6]);
    work[index * 3u + 2u] = bitcast<u32>(laneSums[0][7]);
  }
}

struct Place {
  pos: vec2f,
  rect: vec4f,
}

// Centre and bounds (south, north, west, east) of the first bits of row.
fn cellPlace(blk: Block, row: u32, bits: u32) -> Place {
  var box = decodeBits(keyOf(blk, row), bits, blk.depth, params.maxLevels);
  let o = blk.origin;
  let latExtent = o.y - o.x;
  let lngExtent = o.w - o.z;
  var place: Place;
  place.pos = vec2f(o.x + (box.lo[0] + box.size[0] * 0.5) * latExtent,
                    o.z + (box.lo[1] + box.size[1] * 0.5) * lngExtent);
  place.rect = vec4f(o.x + box.lo[0] * latExtent, o.x + (box.lo[0] + box.size[0]) * latExtent,
                     o.z + box.lo[1] * lngExtent, o.z + (box.lo[1] + box.size[1]) * lngExtent);
  return place;
}

fn metricCentroid(count: f32, latSum: f32, lngSum: f32) -> vec2f {
  var scale = 1.0;
  if (abs(latSum) / count > ${SCALED_DETECTION_THRESHOLD}.0) {
    scale = params.metricScale;
  }
  let weight = scale * count;
  return vec2f(latSum / weight - params.latOffset, lngSum / weight - params.lngOffset);
}

// The anchor nudge of the v1 worker: a point outside the view moves to the
// centre of the cell's intersection with the view, when there is one.
fn nudge(pos: vec2f, rect: vec4f) -> vec2f {
  let v = params.view;
  if (v.y <= v.x || v.w <= v.z) {
    return pos;
  }
  if (pos.x >= v.x && pos.x <= v.y && pos.y >= v.z && pos.y <= v.w) {
    return pos;
  }
  let south = max(rect.x, v.x);
  let north = min(rect.y, v.y);
  let west = max(rect.z, v.z);
  let east = min(rect.w, v.w);
  if (north <= south || east <= west) {
    return pos;
  }
  return vec2f((south + north) * 0.5, (west + east) * 0.5);
}

fn ruleShift(r: u32) -> f32 {
  if (r == 0u) {
    return params.shift0;
  }
  if (r == 1u) {
    return params.shift1;
  }
  return params.shift2;
}

fn ruleValue(col: i32, count: f32, value: f32) -> f32 {
  if (col == -1) {
    return count;
  }
  return value;
}

@compute @workgroup_size(64)
fn writeOutputs(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) lid: vec3u) {
  let index = outputIndex(group);
  if (index >= params.capacity) {
    return;
  }
  let cell = cellAt(index);
  var count = 0u;
  var acc = array<f32, 8>(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
  var located = false;
  if (cell.isVirtual) {
    addRows(cell.blk, cell.runs.a, lid.x, 0u, 8u, &count, &acc);
    addRows(cell.blk, cell.runs.b, lid.x, 0u, 8u, &count, &acc);
    located = hasMetricPosition(cell.blk);
  } else {
    for (var e = 0u; e < cell.entryCount; e++) {
      let entry = entryAt(params.entriesAt, cell.firstEntry + e);
      let blk = blockAt(entry.blockHandle);
      addRows(blk, vec2u(entry.firstRow, entry.firstRow + entry.rowCount), lid.x, 0u, 8u, &count, &acc);
      located = located || hasMetricPosition(blk);
    }
  }
  laneCount[lid.x] = count;
  laneSums[lid.x] = acc;
  workgroupBarrier();
  treeReduce(lid.x);

  // The first row of the cell gives its geometry; an empty virtual bin has none.
  var row = cell.entry.firstRow;
  var rows = cell.entryCount;
  if (cell.isVirtual) {
    rows = (cell.runs.a.y - cell.runs.a.x) + (cell.runs.b.y - cell.runs.b.x);
    row = cell.runs.a.x;
    if (cell.runs.a.y == cell.runs.a.x) {
      row = cell.runs.b.x;
    }
  }
  if (lid.x != 0u || rows == 0u) {
    return;
  }

  let total = f32(laneCount[0]);
  var n = 0.0;
  var d = 0.0;
  for (var r = 0u; r < params.ruleCount; r++) {
    let rule = params.rules[r];
    let num = ruleValue(rule.num, total, laneSums[0][2u * r]);
    let den = ruleValue(rule.den, total, laneSums[0][2u * r + 1u]);
    if (num > 0.0 && den > rule.minDen) {
      n = num - ruleShift(r) * den;
      d = den;
      if (rule.transform == 1u) {
        n = log(1.0 + num);
        d = 1.0;
      }
      break;
    }
  }

  let blk = cell.blk;
  // The field row of the output: its Cell and the value of the rules, before
  // any transition marker.
  if (params.fieldRows != 0u) {
    let zone = params.zoneCellsAt + cell.firstEntry * 3u;
    let key = decodeCell(keyOf(blk, row), cell.bits, blk.depth, params.maxLevels,
                         vec3u(plan[zone], plan[zone + 1u], plan[zone + 2u]));
    let at = params.fieldRows + index * ${FIELD_ROW_WORDS}u;
    field[at] = key.x;
    field[at + 1u] = key.y;
    field[at + 2u] = key.z;
    field[at + 3u] = cell.entry.resolution + 1u;
    field[at + 4u] = bitcast<u32>(n);
    field[at + 5u] = bitcast<u32>(d);
  }
  let own = cellPlace(blk, row, cell.bits);
  var pos = own.pos;
  if (located && total > 0.0) {
    pos = metricCentroid(total, laneSums[0][6], laneSums[0][7]);
  }
  var parent = pos;
  var parentRect = own.rect;
  let anchor = bitcast<i32>(plan[params.parentsAt + index]);
  if (cell.isVirtual || anchor >= 0) {
    let above = cellPlace(blk, row, cell.bits - params.size);
    parent = above.pos;
    parentRect = above.rect;
    if (cell.isVirtual) {
      let at = (index - (cell.bin & ((1u << params.size) - 1u))) * 3u;
      let parentCount = f32(work[at]);
      if (located && parentCount > 0.0) {
        parent = metricCentroid(parentCount, bitcast<f32>(work[at + 1u]), bitcast<f32>(work[at + 2u]));
      }
    } else {
      let at = params.anchorsAt + u32(anchor) * ${ANCHOR_WORDS}u;
      let parentCount = bitcast<f32>(plan[at]);
      if (bitcast<f32>(plan[at + 1u]) > 0.0 && parentCount > 0.0) {
        parent = metricCentroid(parentCount, bitcast<f32>(plan[at + 2u]), bitcast<f32>(plan[at + 3u]));
      }
    }
  }
  if ((cell.entry.flags & ${FLAG_NUDGE}u) != 0u) {
    pos = nudge(pos, own.rect);
    parent = nudge(parent, parentRect);
  }

  let resolution = f32(cell.entry.resolution);
  var previousN = n;
  var previousD = d;
  if (params.transition == 1u) {
    previousN = 0.0;
    previousD = 0.0;
    if ((cell.entry.flags & ${FLAG_ENTER}u) != 0u && d > 0.0) {
      previousN = resolution;
      previousD = -1.0;
    }
  }
  let o = index * ${INSTANCE_FLOATS}u;
  instances[o] = pos.x;
  instances[o + 1u] = pos.y;
  instances[o + 2u] = parent.x;
  instances[o + 3u] = parent.y;
  instances[o + 4u] = pos.x;
  instances[o + 5u] = pos.y;
  instances[o + 6u] = parent.x;
  instances[o + 7u] = parent.y;
  instances[o + 8u] = n;
  instances[o + 9u] = d;
  instances[o + 10u] = resolution;
  instances[o + 11u] = f32(cell.entry.slot);
  instances[o + 12u] = previousN;
  instances[o + 13u] = previousD;
}

@compute @workgroup_size(256)
fn shiftPrevious(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.previousCount) {
    return;
  }
  let src = i * ${INSTANCE_FLOATS}u;
  let dst = (params.capacity + i) * ${INSTANCE_FLOATS}u;
  for (var k = 0u; k < 4u; k++) {
    instances[dst + k] = previous[src + k];
    instances[dst + 4u + k] = previous[src + k];
  }
  instances[dst + 8u] = 0.0;
  instances[dst + 9u] = 0.0;
  instances[dst + 10u] = previous[src + 10u];
  instances[dst + 11u] = previous[src + 11u];
  instances[dst + 12u] = previous[src + 8u];
  instances[dst + 13u] = previous[src + 9u];
}

// Largest e in [0, count) with plan[at + e] <= x: the entry owning slot x.
fn findEntry(at: u32, count: u32, x: u32) -> u32 {
  var lo = 0u;
  var hi = count - 1u;
  while (lo < hi) {
    let mid = (lo + hi + 1u) >> 1u;
    if (plan[at + mid] <= x) {
      lo = mid;
    } else {
      hi = mid - 1u;
    }
  }
  return lo;
}

// Merge markers on the previous half, for the outputs of the FLAG_LEAVE
// entries of the previous plan.
@compute @workgroup_size(256)
fn markLeave(@builtin(global_invocation_id) gid: vec3u) {
  let w = gid.x;
  if (w >= params.leaveSlotCount) {
    return;
  }
  let e = findEntry(params.leaveSlotStartAt, params.leaveEntryCount, w);
  let entry = entryAt(params.leaveAt, e);
  if ((entry.flags & ${FLAG_LEAVE}u) == 0u) {
    return;
  }
  let slot = entry.outBase + (w - plan[params.leaveSlotStartAt + e]);
  if (slot >= params.previousCount) {
    return;
  }
  let dst = (params.capacity + slot) * ${INSTANCE_FLOATS}u;
  if (instances[dst + 13u] <= 0.0) {
    return;
  }
  instances[dst + 8u] = -params.previousDepth;
  instances[dst + 9u] = -params.currentDepth;
}
`;
