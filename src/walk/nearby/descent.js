import { checkRead } from "../../api/transport.js";
import { State, Monitoring } from "./monitoring.js";
import { Record } from "../../tree/record.js";
import { mapBounded } from "../../network/scheduler.js";
import { ingestChildren } from "./expand.js";

export async function run() {
  checkRead(this.options?.signal);
  if (this.prepare()) {
    if (this.current().final) {
      this.stream();
      return;
    } else {
      await this.query();
      this.level++;
    }
  } else {
    this.level--;
    if (this.level === 0) {
      this.level = this.sets.length;
    }
  }
  await this.run();
}

export function prepare() {
  const layer = this.current();
  if (!layer?.indexed) {
    // Defensive: level walked past allocated layers (empty collection edge).
    return false;
  }
  layer.indexed.sort();

  let selected = 0;
  let count = 0;
  let records = 0;

  let budget = this.options.cap * this.limit;
  if (this.level > 0 && layer.final && layer.indexed.onlyTerminal && this.level + 1 === this.sets.length) {
    // This sorted frontier contains only results. Select just enough to
    // deliver the next page and satisfy the existing radius/waiting rules.
    const needed = Math.max(this.options.step, this.limit + layer.waiting - layer.loaded.count);
    budget = Math.min(budget, needed - layer.selected.count);
  }
  for (let i = 0; i < layer.indexed.length; i++) {
    const element = layer.indexed.at(i);
    if (
      this.level > 0 &&
      (element.distance() > this.previous().radius || count >= budget)
    ) {
      break;
    }

    if (element instanceof Record && element._terminal !== false) {
      records++;
    }

    layer.selected.add(element);
    selected++;
    count += element.count();
    this.monitoring.send(new Monitoring(this.level, State.Selected, element));
  }

  layer.indexed.remove(selected, count);

  if (this.level === 0) {
    layer.final = false;
    return true;
  }

  if (layer.indexed.count === 0 || layer.indexed.at(0).distance() > this.previous().radius) {
    layer.radius = this.previous().radius;
  } else {
    layer.radius = layer.indexed.at(0).distance();
  }

  this.previous().waiting = layer.indexed.count + layer.waiting;
  this.previous().loaded.count = layer.indexed.count + layer.selected.count + layer.loaded.count;

  const predicted = layer.loaded.count + layer.selected.count - layer.waiting;
  layer.final = layer.final && records === selected && this.level + 1 === this.sets.length;

  return predicted >= this.limit || layer.radius === this.first().radius;
}

/**
 * Fetch children for every selected parent: the records of small elements
 * one by one, the zones of the others in one read per collection.
 */
export async function query() {
  const selectedList = this.current().selected.list;
  // Always allocate the next layer up-front. An element without children
  // never calls next().indexed.add, and run() would then level++ into an
  // undefined layer.
  this.next();
  await queryLayer.call(this, selectedList);
  this.current().loaded.concat(selectedList);
  this.current().selected.clear();
}

/**
 * @param {Array<import("../../tree/zone.js").Zone | import("../../tree/record.js").Record>} selectedList
 */
async function queryLayer(selectedList) {
  /** @type {Array<import("../../tree/record.js").Record>} */
  const records = [];
  /** @type {Map<string, Array<import("../../tree/zone.js").Zone>>} */
  const parentsByColl = new Map();

  for (const element of selectedList) {
    if (
      element instanceof Record ||
      (typeof this.network.readRecords === "function" &&
        element.count() > 0 &&
        element.count() <= 1000)
    ) {
      records.push(element);
      continue;
    }
    const collection = element.collection();
    if (!parentsByColl.has(collection)) {
      parentsByColl.set(collection, []);
    }
    parentsByColl.get(collection).push(element);
  }

  await mapBounded(this.network.concurrency || 4, records, async (record) => {
    try {
      await this.expand(record, (set) => {
        this.next().indexed.add(set);
      });
      this.monitoring.send(new Monitoring(this.level, State.Loaded, record));
    } catch (error) {
      checkRead(this.options?.signal);
      console.error(`Failed to expand ${record.collection()}:`, error);
    }
  });

  for (const [collection, parents] of parentsByColl) {
    const hashes = parents.map((p) => p.hash());
    let map;
    try {
      map = await this.network.readZones(collection, hashes, { signal: this.options?.signal });
    } catch (error) {
      checkRead(this.options?.signal);
      console.error(`Failed to read zones of ${collection}:`, error);
      continue;
    }

    for (const parent of parents) {
      try {
        const elements = map.get(parent.hash());
        // An unresolved zone is unknown, never empty: it is not ingested.
        if (!elements) {
          console.warn(`Zone ${collection}/${parent.hash()} unresolved`);
          continue;
        }
        ingestChildren.call(this, parent, elements, (set) => {
          this.next().indexed.add(set);
        });
        this.monitoring.send(new Monitoring(this.level, State.Loaded, parent));
      } catch (error) {
        checkRead(this.options?.signal);
        console.error(`Failed to ingest zone of ${parent.collection()}:`, error);
      }
    }
  }
}

export function stream() {
  let length = this.options.step;
  if (this.current().selected.count < this.options.step) {
    length = this.current().selected.count;
  }

  const result = [];

  for (let idx = 0; idx < length; idx++) {
    const element = this.current().selected.at(idx);
    result.push(element); // a Record
    this.current().loaded.add(element);
    this.monitoring.send(new Monitoring(this.level, State.Streamed, element));
  }

  this.current().selected.remove(length, length);
  this.output.send(result);
}
