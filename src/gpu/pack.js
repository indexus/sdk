// Pack kernel: a walk plan and the blocks resident in the arena -> the
// renderer's instance buffer, entirely on the GPU (docs/heat-pipeline.md
// §c). Nothing is read back; readBackInstancesForCheck is for tests and the
// browser check only. The reference is walk/pack.testkit.mjs (planToInstancesCPU),
// which matches the frozen v1 output (walk/reference.test.mjs);
// gpu/pack.testkit.mjs runs this kernel's entry points in JS.
//
// The plan names, per output (one instance), the rows that make it:
// - a plain output is one cell; its entries (contiguous in the plan) are the
//   runs of its rows, in one or several blocks, and add up;
// - a FLAG_VIRTUAL entry owns 2^(bits-6) outputs: the rows of one character,
//   binned by the geometric bits that follow it. Rows are sorted by routing
//   digit and a geometric digit is the routing digit minus the level's
//   offset, mod 64: a range of geometric digits is one or two ranges of
//   routing digits. So the rows of a bin are at most two runs, found by
//   binary search, never a scatter.
// One workgroup of 64 lanes per output sums count and the metrics the rules
// need over its runs (strided sums, then a tree: no float atomics) and lane 0
// writes the 14 floats. The parent anchor comes from the plan's anchors
// (zone summaries), or for a virtual bin from its enclosing bin, reduced once
// per sibling group by a first pass.
//
// Transitions reproduce writeSnapshotPair (walk/snapshot.testkit.mjs, the
// v1 CPU pair), whose output for a current target C (n instances) and a
// previous target P is
//   [0, n):     C, with previousValues [12..13] = 0
//               (or, entering by subdivision, [12] = resolution, [13] = -1)
//   [n, n+m):   P, with previousLatLng [4..7] = its [0..3],
//               previousValues [12..13] = its values [8..9], values [8..9] = 0
//               (or, leaving by a merge, [8] = -previousDepth, [9] = -currentDepth)
// A target alone has [4..7] = [0..3] and [12..13] = [8..9]. The markers come
// from the per-zone FLAG_ENTER / FLAG_LEAVE that walk's planMotion sets
// (decision 4) instead of matching cell geometry. The previous target is
// copied (copyBufferToBuffer) before the pack overwrites it, then a shift
// kernel writes it as the previous half: it only reads [0..3] and [8..11],
// which a transition leaves untouched, so the current half of the last
// output is always a valid previous target.
import { bufferUsage, compileShader } from "./device.js";
import {
  ANCHOR_WORDS,
  MAX_GROUPS,
  POSITION_METRICS,
  SCALED_DETECTION_THRESHOLD,
  packShader,
} from "./wgsl/pack.js";
import { FIELD_MAX_RESOLUTION, fieldLayout, indexDispatch, indexShader } from "./field.js";

import {
  ENTRY_WORDS,
  FLAG_ENTER,
  FLAG_LEAVE,
  FLAG_NUDGE,
  FLAG_VIRTUAL,
  FLOATS_PER_INSTANCE as INSTANCE_FLOATS,
} from "../walk/pack.js";

// The walk's entry layout and flags (walk/pack.js) are the kernel's input.
export { FLAG_ENTER, FLAG_LEAVE, FLAG_NUDGE, FLAG_VIRTUAL, INSTANCE_FLOATS };
export const PACK_ENTRY_BYTES = ENTRY_WORDS * 4;
export const INSTANCE_BYTES = INSTANCE_FLOATS * 4;
const POSITION_BOUNDS = 0;
export { POSITION_METRICS, SCALED_DETECTION_THRESHOLD, packShader };

const MAX_RULES = 3;
const ROW_GROUP = 256;
// A column the reduction skips: unused rule slots, bounds position.
const UNUSED = -2;
export const PACK_UNIFORM_BYTES = 176;

/** Reads entry i of a plan: handle, firstRow, rowCount, slot (i32), targetResolution, flags, outBase, binCapacity. */
export function readEntry(entries, i) {
  const at = i * ENTRY_WORDS;
  return {
    handle: entries[at],
    firstRow: entries[at + 1],
    rowCount: entries[at + 2],
    slot: entries[at + 3] | 0,
    targetResolution: entries[at + 4],
    flags: entries[at + 5],
    outBase: entries[at + 6],
    binCapacity: entries[at + 7],
  };
}

/**
 * Heat rules, as the walk reads them: up to three `{num, den, minDen = 0,
 * transform = 0, shift = 0}`, -1 reads count, j reads metric j (0 when no block
 * of the cell has it). The first rule with num > 0 and den > minDen gives
 * (num - shift·den, den), a value num / den - shift (a positive scale for a
 * quantity such as kelvin), or (log1p(num), 1) with transform 1. No rule: (0,
 * 0), which the renderer drops.
 */
export function normalizeHeat(heat, kinds = null) {
  const rules = Array.isArray(heat) ? heat : [];
  if (rules.length > MAX_RULES) {
    throw new RangeError(`pack: at most ${MAX_RULES} heat rules, got ${rules.length}`);
  }
  return rules.map((rule) => {
    const transform = rule.transform ?? 0;
    if (transform !== 0 && transform !== 1) {
      throw new RangeError(`pack: unknown heat transform ${transform}`);
    }
    const num = rule.num ?? -1;
    const den = rule.den ?? -1;
    for (const column of [num, den]) {
      if (!Number.isInteger(column) || column < -1) {
        throw new RangeError(`pack: heat column ${column} is neither -1 (count) nor a metric`);
      }
    }
    // The heat adds the rows of an output (one workgroup per output): only a
    // sum column adds up. Other kinds are read from zone values instead.
    for (const column of [num, den]) {
      const kind = column >= 0 && Array.isArray(kinds) ? (kinds[column] ?? "sum") : "sum";
      if (kind !== "sum") {
        throw new RangeError(`pack: heat column ${column} is a ${kind} column; the heat adds rows, so it reads sums only`);
      }
    }
    const shift = rule.shift ?? 0;
    if (!Number.isFinite(shift) || (shift !== 0 && transform !== 0)) {
      throw new RangeError(`pack: a heat shift needs a finite number and transform 0`);
    }
    return { num, den, minDen: rule.minDen ?? 0, transform, shift };
  });
}

/**
 * Position of an instance and of its parent anchor:
 * `{mode: "bounds" | "metrics", latIndex, lngIndex, metricScale = 1,
 * latOffset = 0, lngOffset = 0}`. Bounds: centre of the cell. Metrics:
 * lat = latSum / (scale·count) - latOffset, falling
 * back to the centre when the cell's blocks lack those metrics.
 */
export function normalizePosition(position = {}) {
  const mode = position.mode === "metrics" ? POSITION_METRICS : POSITION_BOUNDS;
  const latIndex = position.latIndex ?? -1;
  const lngIndex = position.lngIndex ?? -1;
  if (
    mode === POSITION_METRICS &&
    !(Number.isInteger(latIndex) && latIndex >= 0 && Number.isInteger(lngIndex) && lngIndex >= 0)
  ) {
    throw new RangeError("pack: metrics position needs latIndex and lngIndex");
  }
  return {
    mode,
    latIndex: mode === POSITION_METRICS ? latIndex : UNUSED,
    lngIndex: mode === POSITION_METRICS ? lngIndex : UNUSED,
    metricScale: position.metricScale ?? 1,
    latOffset: position.latOffset ?? 0,
    lngOffset: position.lngOffset ?? 0,
  };
}

/**
 * Checks a walk plan against the arena and lays out everything a pack needs:
 * uniform bytes, the plan buffer (tables, entries, per-output entry ranges,
 * parents, anchors, leave entries) and dispatch sizes. Shared by encode and
 * by the float32 emulation, so both run on the same bytes.
 *
 * @param job.info        (handle) => {n, depth, suffixChars} or null
 * @param job.tables      spaceTables(space) of gpu/cells.js
 * @param job.plan        walkViewport(...) result
 * @param job.transition  null, or {previousCount, previousEntries, previousDepth, currentDepth}
 * @param job.field       null, or {cellOf}: the pack also writes a field (gpu/field.js);
 *   cellOf(handle) gives the coordinates of the block's parent zone (space.xyz)
 */
export function preparePack({
  info,
  tables,
  plan,
  heat,
  position,
  transition = null,
  field = null,
}) {
  const rules = normalizeHeat(heat, plan.kinds);
  const place = normalizePosition(position);
  const { entries, capacity, parents, anchors, anchorStride, step } = plan;
  const size = tables.coordinates;
  const entryCount = entries.length / ENTRY_WORDS;
  const anchorCount = anchorStride > 0 ? anchors.length / anchorStride : 0;
  if (!Number.isInteger(entryCount) || parents.length !== capacity || step * size !== 6) {
    throw new RangeError("pack: not a walk plan for this Space");
  }

  // Per output: its first entry and how many follow (virtual bins: their one entry).
  const outputs = new Uint32Array(2 * capacity);
  let virtualEntries = 0;
  let coarsest = FIELD_MAX_RESOLUTION;
  for (let e = 0; e < entryCount; e++) {
    const entry = readEntry(entries, e);
    const block = info(entry.handle);
    if (!block) {
      throw new RangeError(
        `pack: entry ${e} reads handle ${entry.handle}, which is not in the arena`,
      );
    }
    if (entry.rowCount === 0 || entry.firstRow + entry.rowCount > block.n) {
      throw new RangeError(
        `pack: entry ${e} reads rows ${entry.firstRow}+${entry.rowCount} of ${block.n}`,
      );
    }
    const bits = (entry.targetResolution - block.depth * step) * size;
    if (bits < 0 || bits > 6 * block.suffixChars) {
      throw new RangeError(
        `pack: entry ${e} targets resolution ${entry.targetResolution}, outside its block`,
      );
    }
    if (field && entry.targetResolution > FIELD_MAX_RESOLUTION) {
      throw new RangeError(
        `pack: a field holds resolutions up to ${FIELD_MAX_RESOLUTION}, entry ${e} has ${entry.targetResolution}`,
      );
    }
    coarsest = Math.min(coarsest, entry.targetResolution);
    if (entry.outBase + entry.binCapacity > capacity) {
      throw new RangeError(`pack: entry ${e} writes beyond the plan's capacity ${capacity}`);
    }
    if (entry.flags & FLAG_VIRTUAL) {
      if (bits < 6 + size || bits > 36 || entry.binCapacity !== 2 ** (bits - 6)) {
        throw new RangeError(
          `pack: virtual entry ${e} has ${entry.binCapacity} bins for ${bits} bits`,
        );
      }
      for (let b = 0; b < entry.binCapacity; b++) {
        if (outputs[2 * (entry.outBase + b) + 1] !== 0) {
          throw new RangeError(`pack: virtual entry ${e} shares an output`);
        }
        outputs.set([e, 1], 2 * (entry.outBase + b));
      }
      virtualEntries++;
      continue;
    }
    const out = entry.outBase;
    const anchor = parents[out];
    if (entry.binCapacity !== 1 || anchor >= anchorCount || (anchor >= 0 && bits < size)) {
      throw new RangeError(`pack: entry ${e} is not one anchored cell`);
    }
    if (outputs[2 * out + 1] === 0) {
      outputs[2 * out] = e;
    } else if (
      outputs[2 * out] + outputs[2 * out + 1] !== e ||
      readEntry(entries, e - 1).flags & FLAG_VIRTUAL
    ) {
      throw new RangeError(`pack: the entries of output ${out} are not contiguous`);
    }
    outputs[2 * out + 1]++;
  }

  const leave = transition?.previousEntries ?? new Uint32Array(0);
  const leaveEntryCount = leave.length / ENTRY_WORDS;
  const leaveSlotStart = new Uint32Array(leaveEntryCount + 1);
  for (let e = 0; e < leaveEntryCount; e++) {
    leaveSlotStart[e + 1] = leaveSlotStart[e] + readEntry(leave, e).binCapacity;
  }
  const leaveSlotCount = leaveSlotStart[leaveEntryCount];
  const previousCount = transition ? transition.previousCount : 0;

  // plan buffer = [mask | offset | entries | outputs | parents | anchors | leave | leaveSlotStart
  //                | zone cells (3 per entry, with a field)]
  const entriesAt = tables.mask.length + tables.offset.length;
  const outputsAt = entriesAt + entries.length;
  const parentsAt = outputsAt + outputs.length;
  const anchorsAt = parentsAt + capacity;
  const leaveAt = anchorsAt + anchorCount * ANCHOR_WORDS;
  const leaveSlotStartAt = leaveAt + leave.length;
  const zoneCellsAt = leaveSlotStartAt + leaveEntryCount + 1;
  const words = new Uint32Array(zoneCellsAt + (field ? 3 * entryCount : 0));
  const floats = new Float32Array(words.buffer);
  words.set(tables.mask, 0);
  words.set(tables.offset, tables.mask.length);
  words.set(entries, entriesAt);
  words.set(outputs, outputsAt);
  new Int32Array(words.buffer, parentsAt * 4, capacity).set(parents);
  // Anchor rows for the kernel: count, has lat/lng, lat sum, lng sum.
  for (let a = 0; a < anchorCount; a++) {
    const row = a * anchorStride;
    const length = anchors[row + 1];
    const located =
      place.mode === POSITION_METRICS && place.latIndex < length && place.lngIndex < length;
    const at = anchorsAt + a * ANCHOR_WORDS;
    floats[at] = anchors[row];
    floats[at + 1] = located ? 1 : 0;
    floats[at + 2] = located ? anchors[row + 2 + place.latIndex] : 0;
    floats[at + 3] = located ? anchors[row + 2 + place.lngIndex] : 0;
  }
  words.set(leave, leaveAt);
  words.set(leaveSlotStart, leaveSlotStartAt);
  const layout = field && fieldLayout(capacity);
  if (field) {
    const cells = new Map();
    for (let e = 0; e < entryCount; e++) {
      const { handle } = readEntry(entries, e);
      if (!cells.has(handle)) cells.set(handle, field.cellOf(handle));
      words.set(cells.get(handle), zoneCellsAt + 3 * e);
    }
  }

  const uniform = new ArrayBuffer(PACK_UNIFORM_BYTES);
  const f32 = new Float32Array(uniform);
  const u32 = new Uint32Array(uniform);
  const i32 = new Int32Array(uniform);
  for (let r = 0; r < MAX_RULES; r++) {
    const rule = rules[r];
    i32[4 * r] = rule ? rule.num : UNUSED;
    i32[4 * r + 1] = rule ? rule.den : UNUSED;
    f32[4 * r + 2] = rule ? rule.minDen : 0;
    u32[4 * r + 3] = rule ? rule.transform : 0;
  }
  f32.set(viewRect(plan.strictView), 12);
  u32[16] = rules.length;
  u32[17] = place.mode;
  i32[18] = place.latIndex;
  i32[19] = place.lngIndex;
  f32[20] = place.metricScale;
  f32[21] = place.latOffset;
  f32[22] = place.lngOffset;
  u32[23] = tables.maxLevels;
  u32.set([step, size, capacity, entriesAt], 24);
  u32.set([outputsAt, parentsAt, anchorsAt, leaveAt], 28);
  u32.set([leaveSlotStartAt, leaveEntryCount, leaveSlotCount, transition ? 1 : 0], 32);
  f32[36] = transition?.previousDepth ?? 0;
  f32[37] = transition?.currentDepth ?? 0;
  u32[38] = previousCount;
  u32[39] = layout ? layout.rowsAt : 0;
  u32[40] = zoneCellsAt;
  for (let r = 0; r < MAX_RULES; r++) f32[41 + r] = rules[r]?.shift ?? 0;

  return {
    uniform,
    plan: words,
    workWords: 3 * capacity,
    capacity,
    previousCount,
    leaveSlotCount,
    // Enclosing bins are only read for metric positions of virtual bins.
    virtualParents: virtualEntries > 0 && place.mode === POSITION_METRICS,
    field: layout && {
      ...layout,
      header: Uint32Array.of(layout.tableSize, capacity, entryCount > 0 ? coarsest : 0, 0),
    },
  };
}

// [south, north, west, east]; an empty rect disables the anchor nudge.
function viewRect(view) {
  if (!view) {
    return [0, 0, 0, 0];
  }
  const [south, north, west, east] = view;
  if (![south, north, west, east].every(Number.isFinite) || north <= south || east <= west) {
    return [0, 0, 0, 0];
  }
  return [south, north, west, east];
}

// Bindings each entry point uses; layout "auto" drops the others.
export const PACK_STAGES = [
  { entryPoint: "reduceParents", bindings: [0, 1, 2, 3, 4, 5, 6] },
  { entryPoint: "writeOutputs", bindings: [0, 1, 2, 3, 4, 5, 6, 7, 9] },
  { entryPoint: "shiftPrevious", bindings: [0, 7, 8] },
  { entryPoint: "markLeave", bindings: [0, 1, 7] },
];

/**
 * Dispatches of one pack, in order, as [entryPoint, x, y]. Stages with no
 * work are left out.
 */
export function packDispatches(job) {
  const dispatches = [];
  if (job.capacity > 0) {
    const x = Math.min(job.capacity, MAX_GROUPS);
    const y = Math.ceil(job.capacity / MAX_GROUPS);
    if (job.virtualParents) {
      dispatches.push(["reduceParents", x, y]);
    }
    dispatches.push(["writeOutputs", x, y]);
  }
  if (job.previousCount > 0) {
    dispatches.push(["shiftPrevious", Math.ceil(job.previousCount / ROW_GROUP), 1]);
    if (job.leaveSlotCount > 0) {
      dispatches.push(["markLeave", Math.ceil(job.leaveSlotCount / ROW_GROUP), 1]);
    }
  }
  return dispatches;
}

/** Usage of the instance buffer: drawn, packed into, copied for transitions. */
function instanceUsage() {
  return bufferUsage.VERTEX | bufferUsage.STORAGE | bufferUsage.COPY_SRC | bufferUsage.COPY_DST;
}

/** An instance buffer for `instances` instances, with the usage the pack needs. */
export function createInstanceBuffer(device, instances) {
  return device.createBuffer({
    label: "pack-instances",
    size: Math.max(INSTANCE_BYTES, instances * INSTANCE_BYTES),
    usage: instanceUsage(),
  });
}

/**
 * Compiles the pack kernel on `device` (the shared device of gpu/device.js).
 * After a device loss, create a new kernel on the new device.
 * @returns {Promise<{encode: Function, destroy: Function}>}
 */
export async function createPackKernel(device) {
  const module = await compileShader(device, "pack", packShader);
  const pipelines = {};
  await Promise.all(
    PACK_STAGES.map(async ({ entryPoint }) => {
      pipelines[entryPoint] = await device.createComputePipelineAsync({
        label: `pack-${entryPoint}`,
        layout: "auto",
        compute: { module, entryPoint },
      });
    }),
  );
  const bindings = Object.fromEntries(
    PACK_STAGES.map((stage) => [stage.entryPoint, stage.bindings]),
  );
  const indexPipeline = await device.createComputePipelineAsync({
    label: "pack-indexField",
    layout: "auto",
    compute: {
      module: device.createShaderModule({ label: "field-index", code: indexShader }),
      entryPoint: "indexField",
    },
  });

  const uniform = device.createBuffer({
    label: "pack-params",
    size: PACK_UNIFORM_BYTES,
    usage: bufferUsage.UNIFORM | bufferUsage.COPY_DST,
  });
  const owned = { plan: null, work: null, previous: null, field: null };

  // Kernel-owned scratch, grown by doubling, never shrunk.
  function scratch(name, bytes) {
    const current = owned[name];
    if (current && current.size >= bytes) {
      return current;
    }
    current?.destroy();
    const size = Math.max(256, 2 ** Math.ceil(Math.log2(Math.max(4, bytes))));
    owned[name] = device.createBuffer({
      label: `pack-${name}`,
      size,
      usage: bufferUsage.STORAGE | bufferUsage.COPY_DST,
    });
    return owned[name];
  }

  /**
   * Encodes one pack into `encoder`. Submit it before the next encode: the
   * uniform and the plan are written with queue.writeBuffer.
   *
   * @param {GPUCommandEncoder} encoder
   * @param {object} request
   * @param request.arena        createArena(...) holding every handle of the plan
   * @param request.tables       spaceTables(space) of gpu/cells.js
   * @param request.plan         walkViewport(...) result (after planMotion for a transition)
   * @param request.heat         rules, see normalizeHeat
   * @param request.position     see normalizePosition
   * @param request.output       instance buffer (createInstanceBuffer)
   * @param request.transition   null for a steady target, or {previous: {buffer, count},
   *   previousEntries, previousDepth, currentDepth}: the buffer holding the
   *   last target, the last plan's entries and planMotion's depths
   * @param request.field        null, or {buffer, cellOf}: also writes and indexes the
   *   field of the plan (gpu/field.js) into `buffer` (createFieldBuffer)
   * @returns {{currentCount: number, instanceCount: number}}
   */
  function encode(encoder, request) {
    const { arena, tables, plan, heat, position, output, transition = null } = request;
    const field = request.field ?? null;
    if (arena.device && arena.device !== device) {
      throw new Error("pack: the arena lives on another device");
    }
    const job = preparePack({
      info: arena.info,
      tables,
      plan,
      heat,
      position,
      transition: transition && { ...transition, previousCount: transition.previous.count },
      field,
    });
    const instanceCount = job.capacity + job.previousCount;
    if (field && field.buffer.size < job.field.words * 4) {
      throw new RangeError(
        `pack: the field holds ${field.buffer.size} bytes, the plan needs ${job.field.words * 4}`,
      );
    }
    if (output.size < instanceCount * INSTANCE_BYTES) {
      throw new RangeError(
        `pack: output holds ${output.size} bytes, ${instanceCount} instances need ${instanceCount * INSTANCE_BYTES}`,
      );
    }
    if (output.usage !== undefined && (output.usage & instanceUsage()) !== instanceUsage()) {
      throw new RangeError("pack: output needs VERTEX | STORAGE | COPY_SRC | COPY_DST");
    }

    device.queue.writeBuffer(uniform, 0, job.uniform);
    const planBuffer = scratch("plan", job.plan.byteLength);
    device.queue.writeBuffer(planBuffer, 0, job.plan);
    const previousBytes = job.previousCount * INSTANCE_BYTES;
    const resources = {
      0: uniform,
      1: planBuffer,
      2: arena.table,
      3: arena.buffers.keys,
      4: arena.buffers.count,
      5: arena.buffers.metrics,
      6: scratch("work", job.workWords * 4),
      7: output,
      8: scratch("previous", previousBytes),
      // Without a field the binding is bound and never written.
      9: field ? field.buffer : scratch("field", 4),
    };
    if (field) {
      device.queue.writeBuffer(field.buffer, 0, job.field.header);
      encoder.clearBuffer(field.buffer, 16, job.field.words * 4 - 16);
    }

    // The previous target is read before the pack overwrites it.
    if (previousBytes > 0) {
      encoder.copyBufferToBuffer(transition.previous.buffer, 0, resources[8], 0, previousBytes);
    }
    // Outputs no row reaches (unused virtual bins) stay zero: the renderer drops them.
    if (job.capacity > 0) {
      encoder.clearBuffer(output, 0, job.capacity * INSTANCE_BYTES);
    }
    for (const [entryPoint, x, y] of packDispatches(job)) {
      const pipeline = pipelines[entryPoint];
      const bindGroup = device.createBindGroup({
        label: `pack-${entryPoint}`,
        layout: pipeline.getBindGroupLayout(0),
        entries: bindings[entryPoint].map((binding) => ({
          binding,
          resource: { buffer: resources[binding] },
        })),
      });
      const pass = encoder.beginComputePass({ label: `pack-${entryPoint}` });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(x, y);
      pass.end();
    }
    if (field && job.capacity > 0) {
      const pass = encoder.beginComputePass({ label: "pack-indexField" });
      pass.setPipeline(indexPipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          label: "pack-indexField",
          layout: indexPipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: field.buffer } }],
        }),
      );
      pass.dispatchWorkgroups(...indexDispatch(job.capacity));
      pass.end();
    }
    return { currentCount: job.capacity, instanceCount };
  }

  function destroy() {
    uniform.destroy();
    for (const buffer of Object.values(owned)) {
      buffer?.destroy();
    }
  }

  return { encode, destroy };
}

/**
 * Copies `count` instances of an instance buffer back to the CPU. For tests
 * and the browser check only: the render path never maps its instances.
 * @returns {Promise<Float32Array>}
 */
export async function readBackInstancesForCheck(device, buffer, count) {
  const bytes = Math.max(4, count * INSTANCE_BYTES);
  const flags = globalThis.GPUBufferUsage;
  const read = device.createBuffer({
    label: "pack-readback",
    size: bytes,
    usage: flags.MAP_READ | flags.COPY_DST,
  });
  try {
    const encoder = device.createCommandEncoder({ label: "pack-readback" });
    encoder.copyBufferToBuffer(buffer, 0, read, 0, count * INSTANCE_BYTES);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(globalThis.GPUMapMode.READ);
    const data = new Float32Array(read.getMappedRange(), 0, count * INSTANCE_FLOATS).slice();
    read.unmap();
    return data;
  } finally {
    read.destroy();
  }
}
