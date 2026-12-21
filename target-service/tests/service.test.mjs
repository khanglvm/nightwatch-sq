import assert from "node:assert/strict";
import test from "node:test";
import { RateLedger } from "../src/rate-ledger.mjs";
import { computeBackoffMs, shouldRetryStatus } from "../src/retry-queue.mjs";

test("computeBackoffMs grows exponentially and respects maxMs", () => {
  assert.equal(computeBackoffMs(0, { baseMs: 100, maxMs: 1000 }), 100);
  assert.equal(computeBackoffMs(2, { baseMs: 100, maxMs: 1000 }), 400);
  assert.equal(computeBackoffMs(6, { baseMs: 100, maxMs: 1000 }), 1000);
});

test("shouldRetryStatus retries only transient HTTP failures", () => {
  assert.equal(shouldRetryStatus(429), true);
  assert.equal(shouldRetryStatus(503), true);
  assert.equal(shouldRetryStatus(400), false);
  assert.equal(shouldRetryStatus(200), false);
});

test("RateLedger tracks remaining tokens cleanly", () => {
  const ledger = new RateLedger(5);
  assert.equal(ledger.consume(3), true);
  assert.equal(ledger.remaining(), 2);
  assert.equal(ledger.consume(3), false);
  assert.equal(ledger.remaining(), 2);
});
