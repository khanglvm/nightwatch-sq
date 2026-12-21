/**
 * Lightweight token-bucket rate ledger for webhook dispatch verification.
 */
export class RateLedger {
  constructor(capacity = 10) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError("capacity must be a positive integer");
    }
    this.capacity = capacity;
    this.used = 0;
  }

  consume(units = 1) {
    if (!Number.isInteger(units) || units <= 0) {
      throw new RangeError("units must be a positive integer");
    }
    if (this.used + units > this.capacity) {
      return false;
    }
    this.used += units;
    return true;
  }

  remaining() {
    return this.capacity - this.used;
  }
}
