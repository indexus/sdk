import { Level } from "./level.js";
import { Monitoring, State } from "./monitoring.js";

import { Zone } from "../../tree/zone.js";

import { run, prepare, query, stream } from "./descent.js";
import { expand, addLocation } from "./expand.js";
import { ROOT } from "../../tree/alphabet.js";

class Nearby {
  constructor(spaces, options, output, monitoring, network) {
    this.spaces = spaces;
    this.options = options;
    this.limit = 0;
    this.level = 0;
    this.sets = [new Level()];
    this.output = output;
    this.monitoring = monitoring;
    this.network = network;

    for (const [key, space] of Object.entries(this.spaces)) {
      const element = new Zone(key, ROOT, 0);

      // The root spans the whole collection. Its distance seeds the search
      // radius; it is not a record distance to apply the user's filter to.
      // Locate it, then filter the descendants returned by the network.
      this.addLocation(space, element);

      this.current().indexed.add(element);
      this.current().radius = element.distance();

      this.monitoring.send(new Monitoring(this.level, State.Indexed, element));
    }
  }

  dimensions() {
    const dimensions = {};
    for (const key in this.spaces) {
      const space = this.spaces[key];
      for (let i = 0; i < space.dimensions.length; i++) {
        const dimension = space.dimension(i);
        dimensions[dimension.name()] = dimension;
      }
    }
    return dimensions;
  }

  async search() {
    this.limit += this.options.step;
    await this.run();
  }

  // Level navigation methods
  first() {
    return this.sets[0];
  }

  current() {
    return this.sets[this.level];
  }

  previous() {
    return this.sets[this.level - 1];
  }

  next() {
    if (this.level + 1 === this.sets.length) {
      const last = new Level();
      this.sets.push(last);
      return last;
    }
    return this.sets[this.level + 1];
  }
}

Nearby.prototype.run = run;
Nearby.prototype.prepare = prepare;
Nearby.prototype.query = query;
Nearby.prototype.stream = stream;
Nearby.prototype.expand = expand;
Nearby.prototype.addLocation = addLocation;

export { Nearby };
