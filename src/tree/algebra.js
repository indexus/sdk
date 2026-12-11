// The algebra of a collection's columns (go-indexus-core internal/algebra):
// how the values of zones combine, column by column, in cell order. The
// schema comes from the collection's description (wire/collection.js).

import { ROUTING_ALPHABET } from "./alphabet.js";

/** Whether combining needs the description: a column that is not a sum. */
export function isTyped(description) {
  return description != null && description.schema.some((k) => k !== "sum");
}

/**
 * The key that sorts locations in cell order: one rank per character, the
 * rotation of the name removed. A prefix sorts before its extensions; "@",
 * the root, is the empty key.
 */
export function cellOrder(bitsPerChar, name, location) {
  if (location === "@") return [];
  const size = 1 << bitsPerChar;
  const out = new Array(location.length);
  for (let l = 0; l < location.length; l++) {
    const rot = ROUTING_ALPHABET.indexOf(name[l % name.length]) % size; // a rotation within the base
    out[l] = (ROUTING_ALPHABET.indexOf(location[l]) - rot + size) % size;
  }
  return out;
}

/** Compares two cellOrder keys, as Go's bytes.Compare. */
export function compareCellOrder(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length - b.length;
}

/** The identity of combine. */
export function zeroValue(schema) {
  return {
    count: 0,
    cols: schema.map((k) => (k === "min" ? Infinity : k === "max" ? -Infinity : k === "affine.a" ? 1 : 0)),
  };
}

/** The value of one record. */
export function liftValue(schema, metrics, count = 1) {
  return { count, cols: schema.map((_, i) => metrics[i] ?? 0) };
}

/** left then right, left preceding right in cell order. */
export function combineValues(schema, left, right) {
  if (left.count === 0) return { count: right.count, cols: right.cols.slice() };
  if (right.count === 0) return { count: left.count, cols: left.cols.slice() };
  const cols = new Array(schema.length);
  for (let i = 0; i < schema.length; i++) {
    const l = left.cols[i];
    const r = right.cols[i];
    switch (schema[i]) {
      case "sum":
        cols[i] = l + r;
        break;
      case "min":
        cols[i] = Math.min(l, r);
        break;
      case "max":
        cols[i] = Math.max(l, r);
        break;
      case "first":
        cols[i] = l;
        break;
      case "last":
        cols[i] = r;
        break;
      case "affine.a":
        cols[i] = l * r;
        cols[i + 1] = r * left.cols[i + 1] + right.cols[i + 1];
        i++;
        break;
      default:
        throw new Error(`indexus: unknown column kind ${schema[i]}`);
    }
  }
  return { count: left.count + right.count, cols };
}

/**
 * Fold values keyed by location, in cell order (ties by id): the value of a
 * zone from its children's values, or from its records.
 * @param {{bitsPerChar: number, schema: string[]}} description
 * @param {string} name the collection name (its rotation)
 * @param {{location: string, id?: string, value: {count: number, cols: number[]}}[]} parts
 */
export function foldInCellOrder(description, name, parts) {
  const keyed = parts.map((p) => ({ key: cellOrder(description.bitsPerChar, name, p.location), id: p.id ?? "", value: p.value }));
  keyed.sort((a, b) => compareCellOrder(a.key, b.key) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let acc = zeroValue(description.schema);
  for (const p of keyed) acc = combineValues(description.schema, acc, p.value);
  return acc;
}
