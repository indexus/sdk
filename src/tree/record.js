import { Element } from "./element.js";

class Record extends Element {
  constructor(collection, hash, metrics, id) {
    super();

    this._collection = collection;
    this._hash = hash;
    this._metrics = metrics;
    this._id = id;
  }

  /**
   * Returns the name of the collection this element belongs to.
   * @returns {string}
   */
  collection() {
    return this._collection;
  }

  /**
   * Returns the unique hash identifier of this element.
   * @returns {string}
   */
  hash() {
    return this._hash;
  }

  /**
   * Returns the count of a record: one.
   * @returns {number}
   */
  count() {
    return 1;
  }

  /**
   * Returns the metrics associated with this element.
   * @returns {number[]}
   */
  metrics() {
    return this._metrics;
  }

  /**
   * Returns the unique identifier of this record.
   * @returns {string}
   */
  id() {
    return this._id;
  }
}

export { Record };
