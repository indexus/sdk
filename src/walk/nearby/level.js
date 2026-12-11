import { Frontier } from "./frontier.js";

class Level {
  constructor() {
    this.radius = 0;
    this.indexed = new Frontier();
    this.selected = new Frontier();
    this.loaded = new Frontier();
    this.final = true;
    this.waiting = 0;
    this.target = 0;
  }
}

export { Level };
